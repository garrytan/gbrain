/**
 * Frozen master (9fa8fa5ee338326501ac967f37d95958f05bf05e) SQL and bind oracle
 * for the twelve Track 2 repair members.  This deliberately records the
 * leaf boundary rather than importing a caller, so a caller conversion cannot
 * make this test self-fulfilling.
 */
import { expect, test } from 'bun:test';
import type { SqlExecutor } from '../src/core/engine-sql/executor.ts';
import * as repair from '../src/core/engine-sql/track2-repair.ts';
import { SOURCE_CONFIG_OBJECT_SQL } from '../src/core/source-config-sql.ts';
import { NOT_CONVERSATION_SLOT_SQL } from '../src/core/chronicle/ontology.ts';

type Call = { sql: string; params: unknown[] | undefined };

function recorder(rows: Record<string, unknown[]> = {}, fallback: unknown[] = []): { sql: SqlExecutor; calls: Call[] } {
  const calls: Call[] = [];
  const sql = {
    executeRaw: async (text: string, params?: unknown[]) => {
      calls.push({ sql: text, params });
      return (rows[text] ?? fallback) as never[];
    },
  } as unknown as SqlExecutor;
  return { sql, calls };
}

function only(call: { calls: Call[] }): Call {
  expect(call.calls).toHaveLength(1);
  return call.calls[0]!;
}

const sourceConfigObjectSql = `(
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
)`;
const purgeSql = `INSERT INTO page_purges(source_id,content_hash,slug,request_id,item_keys,item_messages) SELECT $1,h,$3,$4::uuid,
        coalesce($5::text[], nullif((SELECT gbrain_page_item_keys(p.frontmatter) FROM pages p WHERE p.source_id=$1 AND p.slug=$3), '{}'), gbrain_slug_item_keys($3)),$6::int FROM unnest($2::text[]) AS h
      ON CONFLICT (source_id,content_hash) DO UPDATE SET slug=EXCLUDED.slug,request_id=EXCLUDED.request_id,item_keys=CASE WHEN $5::text[] IS NULL THEN coalesce(page_purges.item_keys,EXCLUDED.item_keys) ELSE EXCLUDED.item_keys END,item_messages=coalesce(EXCLUDED.item_messages,page_purges.item_messages)`;
const reasonSql = `INSERT INTO reason_purge_tombstones(source_id, commit_sha, path)
    SELECT $1, t.c, t.p FROM unnest($2::text[], $3::text[]) AS t(c, p) ON CONFLICT DO NOTHING RETURNING 1`;
const expireSql = `UPDATE facts
    SET expired_at=now(), context=concat_ws(' | ', $3::text, NULLIF(context,''))
  WHERE source_id=$1 AND id=ANY($2::bigint[]) AND expired_at IS NULL AND row_num IS NULL RETURNING id`;
const impactSql = `INSERT INTO migration_impact_log (
       remediation_id, metric_name, metric_before, metric_after,
       job_id, source_id, brain_id, started_at, idempotency_key,
       applied_by, details
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::text::jsonb)`;
const reattributeSql = `UPDATE facts f
      SET attributed_to='other',
          context=CASE WHEN position(r.note in COALESCE(f.context,''))>0 THEN f.context ELSE concat_ws($3::text, NULLIF(f.context,''), r.note) END
     FROM jsonb_to_recordset($2::text::jsonb) AS r(id bigint, note text)
    WHERE f.source_id=$1 AND f.id=r.id AND (f.attributed_to IS NULL OR f.attributed_to='user') AND f.expired_at IS NULL AND f.superseded_by IS NULL
      AND f.row_num IS NULL
    RETURNING f.id`;
const rehomeSql = 'UPDATE facts SET entity_slug = $3 WHERE source_id = $1 AND entity_slug = $2 AND row_num IS NULL';
const checkpointSql = "UPDATE op_checkpoints SET completed_keys = $3::text::jsonb, updated_at = now() WHERE op = $1 AND fingerprint = $2 AND (completed_keys->0->>'v')::int = $4 RETURNING 1";
const takesSql = `UPDATE takes t SET active=false, updated_at=now()
     FROM pages p
    WHERE p.id=t.page_id AND p.source_id=$1 AND t.id=ANY($2::bigint[]) AND t.active AND t.resolved_at IS NULL AND t.kind='fact' AND t.holder='self'
      AND t.created_at >= (SELECT min(f.consolidated_at) FROM facts f WHERE f.consolidated_into=t.id) - interval '1 second'
      AND NOT EXISTS (SELECT 1 FROM facts f WHERE f.consolidated_into=t.id AND (f.attributed_to IS NULL OR f.attributed_to='user'))
    RETURNING t.id`;
const readersSql = `UPDATE pages SET page_readers = gbrain_access_readers(frontmatter)
        WHERE id = $1 AND page_readers IS DISTINCT FROM gbrain_access_readers(frontmatter) RETURNING id`;
const timelineSql = 'UPDATE timeline_entries SET source=$2, summary=$3, detail=$4 WHERE id=$1';

// These predicates are copied from master, not imported from the candidate leaf.
const ontologySql = `UPDATE facts f SET row_num=NULL, source_markdown_slug=f.source, expired_at=NULL
        WHERE f.id=$1 AND f.source_id=$2 AND f.dimension IS NOT NULL AND COALESCE(source, '') NOT LIKE 'cli:extract-conversation-facts%'
          AND f.row_num IS NOT DISTINCT FROM $3::integer AND f.source_markdown_slug IS NOT DISTINCT FROM $4::text
          AND to_char(f.expired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') IS NOT DISTINCT FROM $5::text AND NOT EXISTS (SELECT 1 FROM facts d WHERE d.source_id=f.source_id AND d.entity_slug=f.entity_slug
  AND d.dimension=f.dimension AND d.value_hash=f.value_hash AND d.source_markdown_slug=f.source
  AND d.valid_from=f.valid_from AND d.id<>f.id)
        RETURNING f.id, f.expired_at IS NOT NULL AS expired`;

test('replayPagePurges preserves master statement and bind order', async () => {
  const r = recorder();
  await repair.replayPagePurges(r.sql, { source_id: 's', content_hashes: ['a', 'b'], slug: 'p', request: '00000000-0000-4000-8000-000000000001' });
  expect(only(r)).toEqual({ sql: purgeSql, params: ['s', ['a', 'b'], 'p', '00000000-0000-4000-8000-000000000001', null, null] });
});

test('restoreArchivedSource binds the master federated patch and source', async () => {
  const r = recorder();
  await repair.restoreArchivedSource(r.sql, 'scope', false);
  expect(only(r)).toEqual({
    sql: `UPDATE sources
     SET archived = false,
         archived_at = NULL,
         archive_expires_at = NULL,
         config = ${sourceConfigObjectSql} || $1::text::jsonb
     WHERE id = $2 AND archived = true
     RETURNING id`,
    params: ['{"federated": false}', 'scope'],
  });
});

test('the literal restore statements remain pinned to their canonical policy fragments', () => {
  expect(repair.RESTORE_ARCHIVED_SOURCE_SQL).toContain(SOURCE_CONFIG_OBJECT_SQL);
  expect(repair.RESTORE_ONTOLOGY_FACT_SQL).toContain(NOT_CONVERSATION_SLOT_SQL);
  expect(repair.RESTORE_ONTOLOGY_FACT_SQL).toContain(`to_char(f.expired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);
  expect(repair.RESTORE_ONTOLOGY_FACT_SQL).toContain(`EXISTS (SELECT 1 FROM facts d WHERE d.source_id=f.source_id AND d.entity_slug=f.entity_slug`);
});

test('writeReasonPurgeTombstones preserves master statement and bind vectors', async () => {
  const r = recorder({ [reasonSql]: [{ ok: 1 }] });
  await expect(repair.writeReasonPurgeTombstones(r.sql, 's', [{ commit_sha: 'c1', path: 'a' }, { commit_sha: 'c2', path: 'b' }])).resolves.toBe(1);
  expect(only(r)).toEqual({ sql: reasonSql, params: ['s', ['c1', 'c2'], ['a', 'b']] });
});

test('expireCapturedFacts preserves master statement and duplicate-id bind vector', async () => {
  const r = recorder({ [expireSql]: [{ id: '4' }] });
  await expect(repair.expireCapturedFacts(r.sql, { sourceId: 's', ids: [4, 4], context: 'captured facts repair' })).resolves.toEqual([{ id: 4 }]);
  expect(only(r)).toEqual({ sql: expireSql, params: ['s', [4, 4], 'captured facts repair'] });
});

test('insertImpactLogRow preserves all eleven master values and JSON bytes', async () => {
  const r = recorder();
  await repair.insertImpactLogRow(r.sql, { remediation_id: 'r', metric_name: 'm', metric_before: 1.5, metric_after: null, job_id: 9, source_id: null, brain_id: 'b', started_at: '2026-01-02T03:04:05.000Z', idempotency_key: null, applied_by: 'agent', details: { nested: { ok: true } } });
  expect(only(r)).toEqual({ sql: impactSql, params: ['r', 'm', 1.5, null, 9, null, 'b', '2026-01-02T03:04:05.000Z', null, 'agent', '{"nested":{"ok":true}}'] });
});

test('reattributeSessionFacts preserves JSON recordset payload and separator', async () => {
  const r = recorder({ [reattributeSql]: [{ id: '7' }] });
  await expect(repair.reattributeSessionFacts(r.sql, { sourceId: 's', facts: [{ id: 7, note: 'speaker' }], separator: ' | ' })).resolves.toEqual([{ id: 7 }]);
  expect(only(r)).toEqual({ sql: reattributeSql, params: ['s', '[{"id":7,"note":"speaker"}]', ' | '] });
});

test('rehomeEntityFacts preserves master statement and source/from/to order', async () => {
  const r = recorder();
  await repair.rehomeEntityFacts(r.sql, { sourceId: 's', from: 'old', to: 'new' });
  expect(only(r)).toEqual({ sql: rehomeSql, params: ['s', 'old', 'new'] });
});

test('replaceOpCheckpointAtVersion preserves JSON payload and expected version', async () => {
  const r = recorder({ [checkpointSql]: [{ ok: 1 }] });
  await expect(repair.replaceOpCheckpointAtVersion(r.sql, 'op', 'fp', [{ v: 2 }, { key: 'x' }], 1)).resolves.toBe(true);
  expect(only(r)).toEqual({ sql: checkpointSql, params: ['op', 'fp', '[{"v":2},{"key":"x"}]', 1] });
});

test('restoreOntologyFact preserves master null-safe predicate and binds', async () => {
  const r = recorder({}, [{ id: '8', expired: false }]);
  await expect(repair.restoreOntologyFact(r.sql, { id: 8, sourceId: 's', rowNum: null, page: null, expiredAt: null })).resolves.toEqual([{ id: 8, expired: false }]);
  expect(only(r)).toEqual({ sql: ontologySql, params: [8, 's', null, null, null] });
});

test('retireSessionTakes preserves master statement and ids', async () => {
  const r = recorder({ [takesSql]: [{ id: '10' }] });
  await expect(repair.retireSessionTakes(r.sql, { sourceId: 's', take_ids: [10, 11] })).resolves.toEqual([{ id: 10 }]);
  expect(only(r)).toEqual({ sql: takesSql, params: ['s', [10, 11]] });
});

test('deriveAccessReaders preserves SQL repair statement', async () => {
  const r = recorder({ [readersSql]: [{ id: '12' }] });
  await expect(repair.deriveAccessReaders(r.sql, 12)).resolves.toEqual([{ id: 12 }]);
  expect(only(r)).toEqual({ sql: readersSql, params: [12] });
});

test('rewriteTimelineRow is the master id-only four-bind update', async () => {
  const r = recorder();
  await repair.rewriteTimelineRow(r.sql, { id: 13, source: 'src', summary: 'sum', detail: 'detail' });
  expect(only(r)).toEqual({ sql: timelineSql, params: [13, 'src', 'sum', 'detail'] });
});
