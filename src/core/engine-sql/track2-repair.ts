/** Exact master SQL leaves for the Track 2 purge and repair caller conversions. */
import type { SqlExecutor } from './executor.ts';
import type { ImpactLogInsert, PagePurgeReplay } from '../engine-members/track2-repair.ts';

// These two exact master statements cannot be fragments: their positional bindings are an
// observable caller contract. The companion oracle pins each expanded substring to the canonical
// constants, so this has no independently drifting policy copy.
export const RESTORE_ARCHIVED_SOURCE_SQL = `UPDATE sources
     SET archived = false,
         archived_at = NULL,
         archive_expires_at = NULL,
         config = (
  WITH RECURSIVE
  root_layers(value, depth) AS (
    SELECT COALESCE(config, '{}'::jsonb), 0
    UNION ALL
    SELECT gbrain_try_jsonb(value #>> '{}'), depth + 1
      FROM root_layers
     WHERE depth < 10
       AND jsonb_typeof(value) = 'string'
       AND gbrain_try_jsonb(value #>> '{}') IS NOT NULL
  ),
  root(value) AS (
    SELECT value FROM root_layers ORDER BY depth DESC LIMIT 1
  ),
  fragment_seeds(ordinality, value) AS (
    SELECT 0::bigint, value FROM root WHERE jsonb_typeof(value) = 'object'
    UNION ALL
    SELECT item.ordinality, item.value
      FROM root,
           LATERAL jsonb_array_elements(
             CASE WHEN jsonb_typeof(root.value) = 'array' THEN root.value ELSE '[]'::jsonb END
           ) WITH ORDINALITY AS item(value, ordinality)
  ),
  fragment_layers(ordinality, value, depth) AS (
    SELECT ordinality, value, 0 FROM fragment_seeds
    UNION ALL
    SELECT ordinality, gbrain_try_jsonb(value #>> '{}'), depth + 1
      FROM fragment_layers
     WHERE depth < 10
       AND jsonb_typeof(value) = 'string'
       AND gbrain_try_jsonb(value #>> '{}') IS NOT NULL
  ),
  fragments AS (
    SELECT DISTINCT ON (ordinality) ordinality, value
      FROM fragment_layers
     ORDER BY ordinality, depth DESC
  )
  SELECT COALESCE(
    jsonb_object_agg(entry.key, entry.value ORDER BY fragments.ordinality),
    '{}'::jsonb
  )
    FROM fragments
    CROSS JOIN LATERAL jsonb_each(
      CASE WHEN jsonb_typeof(fragments.value) = 'object'
           THEN fragments.value
           ELSE '{}'::jsonb
      END
    ) AS entry(key, value)
) || $1::text::jsonb
     WHERE id = $2 AND archived = true
     RETURNING id`;

export const RESTORE_ONTOLOGY_FACT_SQL = `UPDATE facts f SET row_num=NULL, source_markdown_slug=f.source, expired_at=NULL
        WHERE f.id=$1 AND f.source_id=$2 AND f.dimension IS NOT NULL AND COALESCE(source, '') NOT LIKE 'cli:extract-conversation-facts%'
          AND f.row_num IS NOT DISTINCT FROM $3::integer AND f.source_markdown_slug IS NOT DISTINCT FROM $4::text
          AND to_char(f.expired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') IS NOT DISTINCT FROM $5::text AND NOT EXISTS (SELECT 1 FROM facts d WHERE d.source_id=f.source_id AND d.entity_slug=f.entity_slug
  AND d.dimension=f.dimension AND d.value_hash=f.value_hash AND d.source_markdown_slug=f.source
  AND d.valid_from=f.valid_from AND d.id<>f.id)
        RETURNING f.id, f.expired_at IS NOT NULL AS expired`;

const ids = (rows: Array<{ id: number | string }>) => rows.map(({ id }) => ({ id: Number(id) }));

export async function replayPagePurges(sql: SqlExecutor, row: PagePurgeReplay): Promise<void> {
  // A line from before the item was recorded says nothing about it: then a record already here does, else the restored page unless it shows no item, and last its name.
  await sql.executeRaw(`INSERT INTO page_purges(source_id,content_hash,slug,request_id,item_keys,item_messages) SELECT $1,h,$3,$4::uuid,
        coalesce($5::text[], nullif((SELECT gbrain_page_item_keys(p.frontmatter) FROM pages p WHERE p.source_id=$1 AND p.slug=$3), '{}'), gbrain_slug_item_keys($3)),$6::int FROM unnest($2::text[]) AS h
      ON CONFLICT (source_id,content_hash) DO UPDATE SET slug=EXCLUDED.slug,request_id=EXCLUDED.request_id,item_keys=CASE WHEN $5::text[] IS NULL THEN coalesce(page_purges.item_keys,EXCLUDED.item_keys) ELSE EXCLUDED.item_keys END,item_messages=coalesce(EXCLUDED.item_messages,page_purges.item_messages)`,
  [row.source_id, row.content_hashes, row.slug, row.request, row.item_keys ?? null, row.item_messages ?? null]);
}

export async function restoreArchivedSource(sql: SqlExecutor, sourceId: string, federated: boolean): Promise<boolean> {
  const patch = federated ? '{"federated": true}' : '{"federated": false}';
  const rows = await sql.executeRaw<{ id: string }>(RESTORE_ARCHIVED_SOURCE_SQL, [patch, sourceId]);
  return rows.length > 0;
}

export async function writeReasonPurgeTombstones(sql: SqlExecutor, sourceId: string, pairs: readonly { commit_sha: string; path: string }[]): Promise<number> {
  return (await sql.executeRaw(`INSERT INTO reason_purge_tombstones(source_id, commit_sha, path)
    SELECT $1, t.c, t.p FROM unnest($2::text[], $3::text[]) AS t(c, p) ON CONFLICT DO NOTHING RETURNING 1`,
  [sourceId, pairs.map(pair => pair.commit_sha), pairs.map(pair => pair.path)])).length;
}

export async function expireCapturedFacts(sql: SqlExecutor, args: { sourceId: string; ids: readonly number[]; context: string }) {
  return ids(await sql.executeRaw<{ id: number | string }>(`UPDATE facts
    SET expired_at=now(), context=concat_ws(' | ', $3::text, NULLIF(context,''))
  WHERE source_id=$1 AND id=ANY($2::bigint[]) AND expired_at IS NULL AND row_num IS NULL RETURNING id`, [args.sourceId, args.ids, args.context]));
}

export async function insertImpactLogRow(sql: SqlExecutor, row: ImpactLogInsert): Promise<void> {
  await sql.executeRaw(
    `INSERT INTO migration_impact_log (
       remediation_id, metric_name, metric_before, metric_after,
       job_id, source_id, brain_id, started_at, idempotency_key,
       applied_by, details
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::text::jsonb)`,
    [row.remediation_id, row.metric_name, row.metric_before, row.metric_after, row.job_id, row.source_id, row.brain_id,
      row.started_at, row.idempotency_key, row.applied_by, JSON.stringify(row.details)],
  );
}

export async function reattributeSessionFacts(sql: SqlExecutor, args: { sourceId: string; facts: readonly { id: number; note: string }[]; separator: string }) {
  return ids(await sql.executeRaw<{ id: number | string }>(`UPDATE facts f
      SET attributed_to='other',
          context=CASE WHEN position(r.note in COALESCE(f.context,''))>0 THEN f.context ELSE concat_ws($3::text, NULLIF(f.context,''), r.note) END
     FROM jsonb_to_recordset($2::text::jsonb) AS r(id bigint, note text)
    WHERE f.source_id=$1 AND f.id=r.id AND (f.attributed_to IS NULL OR f.attributed_to='user') AND f.expired_at IS NULL AND f.superseded_by IS NULL
      AND f.row_num IS NULL
    RETURNING f.id`, [args.sourceId, JSON.stringify(args.facts), args.separator]));
}

export async function rehomeEntityFacts(sql: SqlExecutor, args: { sourceId: string; from: string; to: string }): Promise<void> {
  await sql.executeRaw('UPDATE facts SET entity_slug = $3 WHERE source_id = $1 AND entity_slug = $2 AND row_num IS NULL', [args.sourceId, args.from, args.to]);
}

export async function replaceOpCheckpointAtVersion(sql: SqlExecutor, op: string, fingerprint: string, completedKeys: readonly unknown[], expected: number): Promise<boolean> {
  return (await sql.executeRaw("UPDATE op_checkpoints SET completed_keys = $3::text::jsonb, updated_at = now() WHERE op = $1 AND fingerprint = $2 AND (completed_keys->0->>'v')::int = $4 RETURNING 1",
    [op, fingerprint, JSON.stringify(completedKeys), expected])).length === 1;
}

export async function restoreOntologyFact(sql: SqlExecutor, row: { id: number; sourceId: string; rowNum: number | null; page: string | null; expiredAt: string | null }) {
  return (await sql.executeRaw<{ id: number | string; expired: boolean }>(RESTORE_ONTOLOGY_FACT_SQL,
    [row.id, row.sourceId, row.rowNum, row.page, row.expiredAt])).map(result => ({ id: Number(result.id), expired: result.expired }));
}

export async function retireSessionTakes(sql: SqlExecutor, args: { sourceId: string; take_ids: readonly number[] }) {
  return ids(await sql.executeRaw<{ id: number | string }>(`UPDATE takes t SET active=false, updated_at=now()
     FROM pages p
    WHERE p.id=t.page_id AND p.source_id=$1 AND t.id=ANY($2::bigint[]) AND t.active AND t.resolved_at IS NULL AND t.kind='fact' AND t.holder='self'
      AND t.created_at >= (SELECT min(f.consolidated_at) FROM facts f WHERE f.consolidated_into=t.id) - interval '1 second'
      AND NOT EXISTS (SELECT 1 FROM facts f WHERE f.consolidated_into=t.id AND (f.attributed_to IS NULL OR f.attributed_to='user'))
    RETURNING t.id`, [args.sourceId, args.take_ids]));
}

export async function deriveAccessReaders(sql: SqlExecutor, pageId: number) {
  return ids(await sql.executeRaw<{ id: number | string }>(`UPDATE pages SET page_readers = gbrain_access_readers(frontmatter)
        WHERE id = $1 AND page_readers IS DISTINCT FROM gbrain_access_readers(frontmatter) RETURNING id`, [pageId]));
}

export async function rewriteTimelineRow(sql: SqlExecutor, row: { id: number; source: string; summary: string; detail: string }): Promise<void> {
  await sql.executeRaw('UPDATE timeline_entries SET source=$2, summary=$3, detail=$4 WHERE id=$1', [row.id, row.source, row.summary, row.detail]);
}
