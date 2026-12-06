import type { BrainEngine, TakeBatchInput } from '../core/engine.ts';

/**
 * Copies the `needs_rederive` marks to the target after every page, timeline row and fact has landed, so a row a purge
 * or a trust lowering hid on the source stays hidden on the target. Page, timeline and take ids are reassigned by the
 * copy, so those marks are matched by the row's identity (marked takes are seeded on the target by `(page_id, row_num)`
 * so a later `extract-takes` upserts in place and keeps the hold); fact ids travel unchanged. Each mark lands under the
 * source of the row it names (#10924: an older release filed a cross-source mark under the purged input's source), and a
 * `derived_id` that is not a row id never reaches a bigint cast. Returns the marks written.
 */
export async function copyMigrationNeedsRederive(source: BrainEngine, target: BrainEngine): Promise<number> {
  // The marks come through the typed member (a Rust brain answers it too); a schema before needs_rederive has none.
  const rows = (await source.readMigrationRederiveState()).marks;
  if (rows.length === 0) return 0;
  const writeTarget = async (tx: BrainEngine): Promise<number> => {
    // Seed marked take rows on the target inside the same transaction so the hold binds to their target take id
    // atomically and survives later extract-takes without any exposed window.
    const takeRows = rows.filter(r => r.derived_table === 'takes' && r.take_page_slug != null && r.take_page_source_id != null && r.take_row_num != null);
    if (takeRows.length > 0) {
      const pageCache = new Map<string, { id: number; slug: string; source_id: string } | null>();
      const batch = new Map<string, TakeBatchInput>();
      const affectedPages = new Map<string, { slug: string; source_id: string }>();
      for (const r of takeRows) {
        const key = `${r.take_page_source_id}\0${r.take_page_slug}`;
        let tp = pageCache.get(key);
        if (tp === undefined) {
          const found = await tx.getPage(r.take_page_slug!, { sourceId: r.take_page_source_id! });
          tp = found ? { id: found.id, slug: found.slug, source_id: found.source_id ?? r.take_page_source_id! } : null;
          pageCache.set(key, tp);
        }
        if (!tp) continue;
        const rowNum = Number(r.take_row_num);
        const batchKey = `${tp.id}:${rowNum}`;
        if (!batch.has(batchKey)) {
          batch.set(batchKey, {
            page_id: tp.id,
            row_num: rowNum,
            claim: r.take_claim ?? '',
            kind: (r.take_kind ?? 'take') as TakeBatchInput['kind'],
            holder: r.take_holder ?? 'self',
            weight: Number(r.take_weight ?? 0.5),
            since_date: r.take_since_date ?? undefined,
            until_date: r.take_until_date ?? undefined,
            source: r.take_source ?? undefined,
            active: r.take_active ?? true,
          });
        }
        affectedPages.set(key, { slug: tp.slug, source_id: tp.source_id });
      }
      if (batch.size > 0) {
        await tx.addTakesBatch([...batch.values()]);
        if (typeof tx.setEmotionalWeightBatch === 'function') {
          await tx.setEmotionalWeightBatch([...affectedPages.values()].map(p => ({ ...p, weight: 0 })));
        }
      }
    }
    const inserted = await tx.executeRaw<{ derived_id: string }>(
      `WITH resolved AS (
         SELECT r.derived_table,
                CASE
                  WHEN r.derived_table = 'pages' AND r.page_slug IS NOT NULL THEN (
                    SELECT tp.id::text FROM pages tp WHERE tp.slug = r.page_slug AND tp.source_id = r.page_source_id
                  )
                  WHEN r.derived_table = 'timeline_entries' AND r.tl_page_slug IS NOT NULL THEN (
                    SELECT tte.id::text FROM timeline_entries tte JOIN pages ttp ON ttp.id = tte.page_id
                     WHERE ttp.slug = r.tl_page_slug AND ttp.source_id = r.tl_page_source_id
                       AND tte.date = r.tl_date::date AND tte.summary = r.tl_summary
                       AND tte.source IS NOT DISTINCT FROM r.tl_source
                       AND tte.detail IS NOT DISTINCT FROM r.tl_detail
                     ORDER BY tte.id DESC LIMIT 1
                  )
                  WHEN r.derived_table = 'takes' AND r.take_page_slug IS NOT NULL AND r.take_row_num IS NOT NULL THEN (
                    SELECT tt.id::text FROM takes tt JOIN pages ttp ON ttp.id = tt.page_id
                     WHERE ttp.slug = r.take_page_slug AND ttp.source_id = r.take_page_source_id
                       AND tt.row_num = r.take_row_num
                     LIMIT 1
                  )
                  WHEN r.derived_table IN ('pages', 'timeline_entries', 'takes') THEN NULL
                  ELSE r.derived_id
                END AS target_id,
                r.source_id, r.request_id::uuid AS request_id, r.reason, r.marked_at::timestamptz AS marked_at
           FROM jsonb_to_recordset($1::text::jsonb) AS r(
             derived_table text, derived_id text, source_id text, request_id text, reason text, marked_at text,
             page_slug text, page_source_id text, tl_page_slug text, tl_page_source_id text,
             tl_date text, tl_summary text, tl_source text, tl_detail text,
             take_page_slug text, take_page_source_id text, take_row_num int
           )
       )
       INSERT INTO needs_rederive (derived_table, derived_id, source_id, request_id, reason, marked_at)
       SELECT DISTINCT ON (derived_table, target_id) derived_table, target_id, source_id, request_id, reason, marked_at
         FROM resolved
        WHERE target_id IS NOT NULL
          AND (source_id IS NULL OR EXISTS (SELECT 1 FROM sources s WHERE s.id = resolved.source_id))
        ORDER BY derived_table, target_id, marked_at DESC
       ON CONFLICT (derived_table, derived_id) DO UPDATE
         SET source_id = EXCLUDED.source_id, request_id = EXCLUDED.request_id, reason = EXCLUDED.reason, marked_at = EXCLUDED.marked_at
       RETURNING derived_id`,
      [JSON.stringify(rows)],
    );
    return inserted.length;
  };
  return typeof target.transaction === 'function' ? target.transaction(writeTarget) : writeTarget(target);
}

function makeManifestKey(sourceId: string, slug: string): string {
  return sourceId === 'default' ? slug : `${sourceId}::${slug}`;
}

/**
 * Copies the event timeline rows (`event_page_id` set) once every page exists on the target, each with its event page,
 * so a mark or delete of the event page still hides the row there. `copyPageToTarget` copies a page's own rows only: an
 * event row written through `addTimelineEntry` would lose its event page and read as a plain row. Also clears any legacy
 * plain event rows left by older copiers (including soft-deleted or hard-purged events) before inserting.
 */
export async function copyMigrationEventTimeline(source: BrainEngine, target: BrainEngine, failedKeys: ReadonlySet<string> = new Set()): Promise<number> {
  const scanned = (await source.readMigrationRederiveState()).events;
  const allEvents = scanned.filter(r => r.is_event && r.event_slug != null && r.event_source_id != null);
  const liveEvents = allEvents.filter(
    r => !r.event_deleted
      && !failedKeys.has(makeManifestKey(r.page_source_id, r.page_slug))
      && !failedKeys.has(makeManifestKey(r.event_source_id!, r.event_slug!)),
  );
  const allPlainPrefixed = scanned.filter(r => !r.is_event);
  const copyablePlainPrefixed = allPlainPrefixed.filter(r => !failedKeys.has(makeManifestKey(r.page_source_id, r.page_slug)));

  const apply = async (tx: BrainEngine): Promise<number> => {
    // Reconcile both event-linked rows (event_page_id IS NOT NULL) and plain life-chronicle:event:% rows against the
    // authoritative source before upserting: clears linked rows whose events were soft-deleted or hard-purged between
    // attempts, legacy plain event copies, and stale plain prefixed rows whose summary or detail changed on resume.
    await tx.executeRaw(
      `DELETE FROM timeline_entries te
        WHERE (
          te.event_page_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1
              FROM jsonb_to_recordset($1::text::jsonb) AS r(page_slug text, page_source_id text, event_slug text, event_source_id text, date text, source text, summary text, detail text)
              JOIN pages p ON p.slug = r.page_slug AND p.source_id = r.page_source_id
              JOIN pages ep ON ep.slug = r.event_slug AND ep.source_id = r.event_source_id
             WHERE te.page_id = p.id
               AND te.event_page_id = ep.id
               AND te.date = r.date::date
               AND md5(te.summary) = md5(r.summary)
               AND te.summary = r.summary
               AND te.source IS NOT DISTINCT FROM r.source
               AND COALESCE(te.detail, '') = COALESCE(r.detail, '')
          )
        )
        OR (
          te.event_page_id IS NULL
          AND (
            EXISTS (
              SELECT 1
                FROM jsonb_to_recordset($2::text::jsonb) AS r(page_slug text, page_source_id text, date text, source text, summary text)
                JOIN pages p ON p.slug = r.page_slug AND p.source_id = r.page_source_id
               WHERE te.page_id = p.id
                 AND te.date = r.date::date AND md5(te.summary) = md5(r.summary)
                 AND te.source IS NOT DISTINCT FROM r.source
            )
            OR (
              te.source LIKE 'life-chronicle:event:%'
              AND NOT EXISTS (
                SELECT 1
                  FROM jsonb_to_recordset($3::text::jsonb) AS k(page_slug text, page_source_id text, date text, source text, summary text, detail text)
                  JOIN pages p ON p.slug = k.page_slug AND p.source_id = k.page_source_id
                 WHERE te.page_id = p.id
                   AND te.date = k.date::date AND md5(te.summary) = md5(k.summary)
                   AND te.summary = k.summary
                   AND te.source IS NOT DISTINCT FROM k.source
                   AND COALESCE(te.detail, '') = COALESCE(k.detail, '')
              )
            )
          )
        )`,
      [JSON.stringify(liveEvents), JSON.stringify(allEvents), JSON.stringify(allPlainPrefixed)],
    );
    if (copyablePlainPrefixed.length > 0) {
      await tx.executeRaw(
        `INSERT INTO timeline_entries (page_id, date, source, summary, detail, event_page_id)
         SELECT p.id, k.date::date, k.source, k.summary, COALESCE(k.detail, ''), NULL
           FROM jsonb_to_recordset($1::text::jsonb) AS k(page_slug text, page_source_id text, date text, source text, summary text, detail text)
           JOIN pages p ON p.slug = k.page_slug AND p.source_id = k.page_source_id
         ON CONFLICT (page_id, date, md5(summary), source) DO NOTHING`,
        [JSON.stringify(copyablePlainPrefixed)],
      );
    }
    if (liveEvents.length === 0) return 0;
    return (await tx.executeRaw(
      `INSERT INTO timeline_entries (page_id, date, source, summary, detail, event_page_id)
       SELECT p.id, r.date::date, r.source, r.summary, COALESCE(r.detail, ''), ep.id
         FROM jsonb_to_recordset($1::text::jsonb) AS r(page_slug text, page_source_id text, event_slug text, event_source_id text,
                                                      date text, source text, summary text, detail text)
         JOIN pages p ON p.slug = r.page_slug AND p.source_id = r.page_source_id
         JOIN pages ep ON ep.slug = r.event_slug AND ep.source_id = r.event_source_id
       ON CONFLICT (event_page_id, date) WHERE event_page_id IS NOT NULL
       DO UPDATE SET summary = EXCLUDED.summary, detail = EXCLUDED.detail, page_id = EXCLUDED.page_id, source = EXCLUDED.source
       RETURNING id`,
      [JSON.stringify(liveEvents)],
    )).length;
  };
  return typeof target.transaction === 'function' ? target.transaction(apply) : apply(target);
}
