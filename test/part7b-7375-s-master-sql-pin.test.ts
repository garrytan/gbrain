import { expect, test } from 'bun:test';
import { sameStatements } from './helpers/same-statements.ts';
import { FACTS_ENTITY_MOVED_MESSAGES } from '../src/core/persistence/verb-errors.ts';
import * as s from '../src/core/engine-sql/part7b-7375-s.ts';
import { ATTRIBUTION_PHASES, attributionProvenSql } from '../src/core/engine-sql/part7b-7375-s.ts';

/**
 * Master pins for the page-scan members (part 7b 7.5, group s). Each statement below is the text the caller sent through
 * `executeRaw` at master 509054b0be (src/core/repair/{origin-twins,legacy-twins,frontmatter,segmented-mirror,attribution-backfill,failed-writes,access}.ts),
 * copied from `git show` with only the caller's interpolations evaluated; the helper must keep text, binds and row mapping.
 */
type Raw = Parameters<typeof s.countLiveFileBackedPages>[0];
type Call = { text: string; params: unknown[] | undefined };
function recorder(rows: unknown[][] = []): { raw: Raw; calls: Call[] } {
  const calls: Call[] = [];
  const raw = { executeRaw: async (text: string, params?: unknown[]) => { calls.push({ text, params }); return rows.shift() ?? []; } } as unknown as Raw;
  return { raw, calls };
}

test('countLiveFileBackedPages keeps both master counts', async () => {
  const { raw, calls } = recorder([[{ n: 3 }], [{ n: '5' }], []]);
  expect(await s.countLiveFileBackedPages(raw, 'src')).toBe(3);
  expect(await s.countLiveFileBackedPages(raw, 'src', { nonBlank: true })).toBe(5);
  expect(await s.countLiveFileBackedPages(raw, 'src')).toBe(0);
  expect(calls).toEqual([
    { text: `SELECT count(*)::int AS n FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND source_path IS NOT NULL`, params: ['src'] },
    { text: `SELECT count(*)::int AS n FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND COALESCE(btrim(source_path), '')<>''`, params: ['src'] },
    { text: `SELECT count(*)::int AS n FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND source_path IS NOT NULL`, params: ['src'] },
  ]);
});

test('listOriginTwinGroups keeps its master statement, bind vector and limit', async () => {
  const { raw, calls } = recorder([[{ source_path: 'a.md', ids: ['4', 9], paths: ['a.md', 'a.md'] }]]);
  expect(await s.listOriginTwinGroups(raw, 'src', 3)).toEqual([{ source_path: 'a.md', ids: [4, 9], paths: ['a.md', 'a.md'] }]);
  sameStatements(calls, [{ text: `SELECT source_path, array_agg(id ORDER BY id) AS ids, array_agg(source_path ORDER BY id) AS paths
    FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND source_path IS NOT NULL GROUP BY source_path HAVING count(*) > 1 ORDER BY source_path LIMIT 3`, params: ['src'] }]);
});

test('listLegacyOriginPairs keeps its master statement, bind vector and limit', async () => {
  const { raw, calls } = recorder([[{ legacy_id: '4', legacy_path: 'x/a.md', legacy_slug: 'a', origin: 'a.md' }]]);
  expect(await s.listLegacyOriginPairs(raw, 'src', 'x/', 3)).toEqual([{ legacy_id: 4, legacy_path: 'x/a.md', legacy_slug: 'a', origin: 'a.md' }]);
  sameStatements(calls, [{ text: `SELECT l.id AS legacy_id, l.source_path AS legacy_path, l.slug AS legacy_slug, o.source_path AS origin
      FROM pages l JOIN pages o ON o.source_id=l.source_id AND l.source_path = $2 || o.source_path
      WHERE l.source_id=$1 AND l.deleted_at IS NULL AND o.deleted_at IS NULL AND l.id <> o.id LIMIT 3`, params: ['src', 'x/'] }]);
});

test('countSegmentedOriginPages and listSegmentedSourcePageSlugs keep their master statements', async () => {
  const { raw, calls } = recorder([[{ n: 2 }], [{ slug: 'a' }, { slug: 'b' }]]);
  expect(await s.countSegmentedOriginPages(raw, ['x', 'y'])).toBe(2);
  expect(await s.listSegmentedSourcePageSlugs(raw, 'x')).toEqual(['a', 'b']);
  expect(calls).toEqual([{ text: `SELECT COUNT(*)::int AS n FROM pages
    WHERE source_id=ANY($1::text[]) AND deleted_at IS NULL AND source_path IS NOT NULL AND body_storage='segmented'`, params: [['x', 'y']] }, { text: `SELECT slug FROM pages WHERE source_id=$1 AND body_storage='segmented' AND deleted_at IS NULL ORDER BY slug`, params: ['x'] }]);
});

test('pages: attribution plan, ranged and unfilled statements retain their master text', async () => {
  const phase = ATTRIBUTION_PHASES.find(p => p.table === 'pages')!;
  expect(attributionProvenSql(phase, false) + ' ORDER BY target_id').toBe(`SELECT target_id, (array_agg(source_id))[1] AS source_id, (array_agg(slug))[1] AS slug,
      (array_agg(request_id))[1] AS request_id, (array_agg(principal_kind))[1] AS principal_kind,
      (array_agg(principal_id))[1] AS principal_id
    FROM (SELECT t.id AS target_id, t.source_id, t.slug, r.id::text AS request_id, r.principal_kind, r.principal_id
      FROM pages t JOIN persistence_requests r ON r.state = 'committed' AND r.source_id = t.source_id
       AND r.outcome->>'revision' = t.knowledge_revision::text
     WHERE t.source_id = ANY($1::text[]) AND t.revision_write_request_id IS NULL AND t.revision_principal_kind IS NULL AND (r.operation IN ('put_page','capture','edit_page','append_page','delete_page','restore_page','revert_version')
    AND r.outcome->>'status' IN ('created_or_updated','restored','reverted','soft_deleted')
    AND COALESCE(r.outcome->>'noop', 'false') <> 'true'
  OR r.operation = 'remember' AND r.outcome->>'status' IN ('inserted','superseded') AND EXISTS (
    SELECT 1 FROM facts f WHERE f.id = CASE WHEN r.outcome->>'id' ~ '^[0-9]{1,18}$' THEN (r.outcome->>'id')::bigint END AND f.source_id = r.source_id
       AND f.row_num IS NOT NULL AND f.source_markdown_slug = r.slug))) proof
   GROUP BY target_id HAVING count(*) = 1 ORDER BY target_id`);
  expect(attributionProvenSql(phase, true)).toBe(`SELECT target_id, (array_agg(source_id))[1] AS source_id, (array_agg(slug))[1] AS slug,
      (array_agg(request_id))[1] AS request_id, (array_agg(principal_kind))[1] AS principal_kind,
      (array_agg(principal_id))[1] AS principal_id
    FROM (SELECT t.id AS target_id, t.source_id, t.slug, r.id::text AS request_id, r.principal_kind, r.principal_id
      FROM pages t JOIN persistence_requests r ON r.state = 'committed' AND r.source_id = t.source_id
       AND r.outcome->>'revision' = t.knowledge_revision::text
     WHERE t.source_id = ANY($1::text[]) AND t.revision_write_request_id IS NULL AND t.revision_principal_kind IS NULL AND (r.operation IN ('put_page','capture','edit_page','append_page','delete_page','restore_page','revert_version')
    AND r.outcome->>'status' IN ('created_or_updated','restored','reverted','soft_deleted')
    AND COALESCE(r.outcome->>'noop', 'false') <> 'true'
  OR r.operation = 'remember' AND r.outcome->>'status' IN ('inserted','superseded') AND EXISTS (
    SELECT 1 FROM facts f WHERE f.id = CASE WHEN r.outcome->>'id' ~ '^[0-9]{1,18}$' THEN (r.outcome->>'id')::bigint END AND f.source_id = r.source_id
       AND f.row_num IS NOT NULL AND f.source_markdown_slug = r.slug)) AND t.id BETWEEN $2 AND $3) proof
   GROUP BY target_id HAVING count(*) = 1`);
  expect(phase.unfilled).toBe(`SELECT count(*)::int AS n FROM pages t
     WHERE t.source_id = ANY($1::text[]) AND t.revision_write_request_id IS NULL AND t.revision_principal_kind IS NULL`);
  const { raw, calls } = recorder([[{ target_id: '7' }, { target_id: 9 }], [{ n: '4' }]]);
  expect(await s.listProvenAttributionTargets(raw, 'pages' as never, ['a', 'b'])).toEqual([7, 9]);
  expect(await s.countUnfilledAttribution(raw, 'pages' as never, ['a'])).toBe(4);
  expect(calls).toEqual([{ text: `SELECT target_id, (array_agg(source_id))[1] AS source_id, (array_agg(slug))[1] AS slug,
      (array_agg(request_id))[1] AS request_id, (array_agg(principal_kind))[1] AS principal_kind,
      (array_agg(principal_id))[1] AS principal_id
    FROM (SELECT t.id AS target_id, t.source_id, t.slug, r.id::text AS request_id, r.principal_kind, r.principal_id
      FROM pages t JOIN persistence_requests r ON r.state = 'committed' AND r.source_id = t.source_id
       AND r.outcome->>'revision' = t.knowledge_revision::text
     WHERE t.source_id = ANY($1::text[]) AND t.revision_write_request_id IS NULL AND t.revision_principal_kind IS NULL AND (r.operation IN ('put_page','capture','edit_page','append_page','delete_page','restore_page','revert_version')
    AND r.outcome->>'status' IN ('created_or_updated','restored','reverted','soft_deleted')
    AND COALESCE(r.outcome->>'noop', 'false') <> 'true'
  OR r.operation = 'remember' AND r.outcome->>'status' IN ('inserted','superseded') AND EXISTS (
    SELECT 1 FROM facts f WHERE f.id = CASE WHEN r.outcome->>'id' ~ '^[0-9]{1,18}$' THEN (r.outcome->>'id')::bigint END AND f.source_id = r.source_id
       AND f.row_num IS NOT NULL AND f.source_markdown_slug = r.slug))) proof
   GROUP BY target_id HAVING count(*) = 1 ORDER BY target_id`, params: [['a', 'b']] }, { text: `SELECT count(*)::int AS n FROM pages t
     WHERE t.source_id = ANY($1::text[]) AND t.revision_write_request_id IS NULL AND t.revision_principal_kind IS NULL`, params: [['a']] }]);
});

test('page_versions: attribution plan, ranged and unfilled statements retain their master text', async () => {
  const phase = ATTRIBUTION_PHASES.find(p => p.table === 'page_versions')!;
  expect(attributionProvenSql(phase, false) + ' ORDER BY target_id').toBe(`SELECT target_id, (array_agg(source_id))[1] AS source_id, (array_agg(slug))[1] AS slug,
      (array_agg(request_id))[1] AS request_id, (array_agg(principal_kind))[1] AS principal_kind,
      (array_agg(principal_id))[1] AS principal_id
    FROM (SELECT t.id AS target_id, p.source_id, p.slug, r.id::text AS request_id, r.principal_kind, r.principal_id
      FROM page_versions t JOIN pages p ON p.id = t.page_id
      JOIN persistence_requests r ON r.state = 'committed' AND r.source_id = p.source_id
       AND r.outcome->>'revision' = t.knowledge_revision::text
     WHERE p.source_id = ANY($1::text[]) AND t.write_request_id IS NULL AND t.write_principal_kind IS NULL AND (r.operation IN ('put_page','capture','edit_page','append_page','delete_page','restore_page','revert_version')
    AND r.outcome->>'status' IN ('created_or_updated','restored','reverted','soft_deleted')
    AND COALESCE(r.outcome->>'noop', 'false') <> 'true'
  OR r.operation = 'remember' AND r.outcome->>'status' IN ('inserted','superseded') AND EXISTS (
    SELECT 1 FROM facts f WHERE f.id = CASE WHEN r.outcome->>'id' ~ '^[0-9]{1,18}$' THEN (r.outcome->>'id')::bigint END AND f.source_id = r.source_id
       AND f.row_num IS NOT NULL AND f.source_markdown_slug = r.slug))) proof
   GROUP BY target_id HAVING count(*) = 1 ORDER BY target_id`);
  expect(attributionProvenSql(phase, true)).toBe(`SELECT target_id, (array_agg(source_id))[1] AS source_id, (array_agg(slug))[1] AS slug,
      (array_agg(request_id))[1] AS request_id, (array_agg(principal_kind))[1] AS principal_kind,
      (array_agg(principal_id))[1] AS principal_id
    FROM (SELECT t.id AS target_id, p.source_id, p.slug, r.id::text AS request_id, r.principal_kind, r.principal_id
      FROM page_versions t JOIN pages p ON p.id = t.page_id
      JOIN persistence_requests r ON r.state = 'committed' AND r.source_id = p.source_id
       AND r.outcome->>'revision' = t.knowledge_revision::text
     WHERE p.source_id = ANY($1::text[]) AND t.write_request_id IS NULL AND t.write_principal_kind IS NULL AND (r.operation IN ('put_page','capture','edit_page','append_page','delete_page','restore_page','revert_version')
    AND r.outcome->>'status' IN ('created_or_updated','restored','reverted','soft_deleted')
    AND COALESCE(r.outcome->>'noop', 'false') <> 'true'
  OR r.operation = 'remember' AND r.outcome->>'status' IN ('inserted','superseded') AND EXISTS (
    SELECT 1 FROM facts f WHERE f.id = CASE WHEN r.outcome->>'id' ~ '^[0-9]{1,18}$' THEN (r.outcome->>'id')::bigint END AND f.source_id = r.source_id
       AND f.row_num IS NOT NULL AND f.source_markdown_slug = r.slug)) AND t.id BETWEEN $2 AND $3) proof
   GROUP BY target_id HAVING count(*) = 1`);
  expect(phase.unfilled).toBe(`SELECT count(*)::int AS n FROM page_versions t JOIN pages p ON p.id = t.page_id
     WHERE p.source_id = ANY($1::text[]) AND t.write_request_id IS NULL AND t.write_principal_kind IS NULL`);
  const { raw, calls } = recorder([[{ target_id: '7' }, { target_id: 9 }], [{ n: '4' }]]);
  expect(await s.listProvenAttributionTargets(raw, 'page_versions' as never, ['a', 'b'])).toEqual([7, 9]);
  expect(await s.countUnfilledAttribution(raw, 'page_versions' as never, ['a'])).toBe(4);
  expect(calls).toEqual([{ text: `SELECT target_id, (array_agg(source_id))[1] AS source_id, (array_agg(slug))[1] AS slug,
      (array_agg(request_id))[1] AS request_id, (array_agg(principal_kind))[1] AS principal_kind,
      (array_agg(principal_id))[1] AS principal_id
    FROM (SELECT t.id AS target_id, p.source_id, p.slug, r.id::text AS request_id, r.principal_kind, r.principal_id
      FROM page_versions t JOIN pages p ON p.id = t.page_id
      JOIN persistence_requests r ON r.state = 'committed' AND r.source_id = p.source_id
       AND r.outcome->>'revision' = t.knowledge_revision::text
     WHERE p.source_id = ANY($1::text[]) AND t.write_request_id IS NULL AND t.write_principal_kind IS NULL AND (r.operation IN ('put_page','capture','edit_page','append_page','delete_page','restore_page','revert_version')
    AND r.outcome->>'status' IN ('created_or_updated','restored','reverted','soft_deleted')
    AND COALESCE(r.outcome->>'noop', 'false') <> 'true'
  OR r.operation = 'remember' AND r.outcome->>'status' IN ('inserted','superseded') AND EXISTS (
    SELECT 1 FROM facts f WHERE f.id = CASE WHEN r.outcome->>'id' ~ '^[0-9]{1,18}$' THEN (r.outcome->>'id')::bigint END AND f.source_id = r.source_id
       AND f.row_num IS NOT NULL AND f.source_markdown_slug = r.slug))) proof
   GROUP BY target_id HAVING count(*) = 1 ORDER BY target_id`, params: [['a', 'b']] }, { text: `SELECT count(*)::int AS n FROM page_versions t JOIN pages p ON p.id = t.page_id
     WHERE p.source_id = ANY($1::text[]) AND t.write_request_id IS NULL AND t.write_principal_kind IS NULL`, params: [['a']] }]);
});

test('facts: attribution plan, ranged and unfilled statements retain their master text', async () => {
  const phase = ATTRIBUTION_PHASES.find(p => p.table === 'facts')!;
  expect(attributionProvenSql(phase, false) + ' ORDER BY target_id').toBe(`SELECT target_id, (array_agg(source_id))[1] AS source_id, (array_agg(slug))[1] AS slug,
      (array_agg(request_id))[1] AS request_id, (array_agg(principal_kind))[1] AS principal_kind,
      (array_agg(principal_id))[1] AS principal_id
    FROM (SELECT t.id AS target_id, r.source_id, r.slug, r.id::text AS request_id, r.principal_kind, r.principal_id
      FROM persistence_requests r JOIN facts t ON t.id = CASE WHEN r.outcome->>'id' ~ '^[0-9]{1,18}$' THEN (r.outcome->>'id')::bigint END AND t.source_id = r.source_id
     WHERE r.state = 'committed' AND r.operation = 'remember' AND r.outcome->>'status' IN ('inserted','superseded')
       AND t.source_id = ANY($1::text[]) AND t.write_request_id IS NULL AND t.write_principal_kind IS NULL) proof
   GROUP BY target_id HAVING count(*) = 1 ORDER BY target_id`);
  expect(attributionProvenSql(phase, true)).toBe(`SELECT target_id, (array_agg(source_id))[1] AS source_id, (array_agg(slug))[1] AS slug,
      (array_agg(request_id))[1] AS request_id, (array_agg(principal_kind))[1] AS principal_kind,
      (array_agg(principal_id))[1] AS principal_id
    FROM (SELECT t.id AS target_id, r.source_id, r.slug, r.id::text AS request_id, r.principal_kind, r.principal_id
      FROM persistence_requests r JOIN facts t ON t.id = CASE WHEN r.outcome->>'id' ~ '^[0-9]{1,18}$' THEN (r.outcome->>'id')::bigint END AND t.source_id = r.source_id
     WHERE r.state = 'committed' AND r.operation = 'remember' AND r.outcome->>'status' IN ('inserted','superseded')
       AND t.source_id = ANY($1::text[]) AND t.write_request_id IS NULL AND t.write_principal_kind IS NULL AND t.id BETWEEN $2 AND $3) proof
   GROUP BY target_id HAVING count(*) = 1`);
  expect(phase.unfilled).toBe(`SELECT count(*)::int AS n FROM facts t
     WHERE t.source_id = ANY($1::text[]) AND t.write_request_id IS NULL AND t.write_principal_kind IS NULL`);
  const { raw, calls } = recorder([[{ target_id: '7' }, { target_id: 9 }], [{ n: '4' }]]);
  expect(await s.listProvenAttributionTargets(raw, 'facts' as never, ['a', 'b'])).toEqual([7, 9]);
  expect(await s.countUnfilledAttribution(raw, 'facts' as never, ['a'])).toBe(4);
  expect(calls).toEqual([{ text: `SELECT target_id, (array_agg(source_id))[1] AS source_id, (array_agg(slug))[1] AS slug,
      (array_agg(request_id))[1] AS request_id, (array_agg(principal_kind))[1] AS principal_kind,
      (array_agg(principal_id))[1] AS principal_id
    FROM (SELECT t.id AS target_id, r.source_id, r.slug, r.id::text AS request_id, r.principal_kind, r.principal_id
      FROM persistence_requests r JOIN facts t ON t.id = CASE WHEN r.outcome->>'id' ~ '^[0-9]{1,18}$' THEN (r.outcome->>'id')::bigint END AND t.source_id = r.source_id
     WHERE r.state = 'committed' AND r.operation = 'remember' AND r.outcome->>'status' IN ('inserted','superseded')
       AND t.source_id = ANY($1::text[]) AND t.write_request_id IS NULL AND t.write_principal_kind IS NULL) proof
   GROUP BY target_id HAVING count(*) = 1 ORDER BY target_id`, params: [['a', 'b']] }, { text: `SELECT count(*)::int AS n FROM facts t
     WHERE t.source_id = ANY($1::text[]) AND t.write_request_id IS NULL AND t.write_principal_kind IS NULL`, params: [['a']] }]);
});

test('an unknown attribution table throws before any statement', async () => {
  const { raw, calls } = recorder();
  await expect(s.countUnfilledAttribution(raw, 'takes' as never, ['a'])).rejects.toThrow('unknown table takes');
  await expect(s.listProvenAttributionTargets(raw, 'takes' as never, ['a'])).rejects.toThrow('unknown table takes');
  expect(calls).toEqual([]);
});

test('listFailedWriteRequests keeps its master statements and bind vectors', async () => {
  const replayable = ['put_page', 'edit_page'];
  const { raw, calls } = recorder([[], [], []]);
  await s.listFailedWriteRequests(raw, ['a'], { replayable });
  await s.listFailedWriteRequests(raw, ['a', 'b'], { replayable, factsMovedMessages: FACTS_ENTITY_MOVED_MESSAGES });
  await s.listFailedWriteRequests(raw, ['a'], { replayable, id: 'u' });
  sameStatements(calls, [
    { text: `SELECT r.id::text, r.request_id::text, r.sequence::text, r.operation, r.source_id, r.slug, r.digest, r.state, r.intent, r.authority,
      to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at, r.error_detail->>'origin' AS origin, r.error_code, r.page_id::text AS page_id,
      CASE WHEN r.operation = ANY($2::text[]) AND NOT (r.operation='put_page' AND r.intent ? 'kind') THEN NULL
        ELSE r.operation || COALESCE(':' || (r.intent->>'kind'), '') END AS producer
    FROM persistence_requests r
    WHERE r.source_id = ANY($1::text[]) AND NOT r.compacted AND r.intent IS NOT NULL AND ((r.state='failed' AND (r.error_code='writer_coordinator_required'
  OR (r.error_code='storage_error' AND r.error_message LIKE 'Publication failed (P0001)%'))) OR (r.state='conflict' AND r.error_code='source_changed'))
      
    ORDER BY r.sequence`, params: [['a'], replayable] },
    { text: `SELECT r.id::text, r.request_id::text, r.sequence::text, r.operation, r.source_id, r.slug, r.digest, r.state, r.intent, r.authority,
      to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at, r.error_detail->>'origin' AS origin, r.error_code, r.page_id::text AS page_id,
      CASE WHEN r.operation = ANY($2::text[]) AND NOT (r.operation='put_page' AND r.intent ? 'kind') THEN NULL
        ELSE r.operation || COALESCE(':' || (r.intent->>'kind'), '') END AS producer
    FROM persistence_requests r
    WHERE r.source_id = ANY($1::text[]) AND NOT r.compacted AND r.intent IS NOT NULL AND ((r.state='failed' AND (r.error_code='writer_coordinator_required'
  OR (r.error_code='storage_error' AND r.error_message LIKE 'Publication failed (P0001)%'))) OR (r.state='conflict' AND r.error_code='source_changed') OR (r.operation='extract_facts' AND r.state='conflict' AND r.error_code='revision_conflict'
  AND r.error_message IN ('The fact entity changed after extraction admission.','The fact entity changed during preparation.','The fact deduplication state changed before publication.','The page changed during preparation.','The page changed after it was read. Read its current revision before retrying.')))
      
    ORDER BY r.sequence`, params: [['a', 'b'], replayable] },
    { text: `SELECT r.id::text, r.request_id::text, r.sequence::text, r.operation, r.source_id, r.slug, r.digest, r.state, r.intent, r.authority,
      to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at, r.error_detail->>'origin' AS origin, r.error_code, r.page_id::text AS page_id,
      CASE WHEN r.operation = ANY($2::text[]) AND NOT (r.operation='put_page' AND r.intent ? 'kind') THEN NULL
        ELSE r.operation || COALESCE(':' || (r.intent->>'kind'), '') END AS producer
    FROM persistence_requests r
    WHERE r.source_id = ANY($1::text[]) AND NOT r.compacted AND r.intent IS NOT NULL AND ((r.state='failed' AND (r.error_code='writer_coordinator_required'
  OR (r.error_code='storage_error' AND r.error_message LIKE 'Publication failed (P0001)%'))) OR (r.state='conflict' AND r.error_code='source_changed'))
      AND r.id=$3::uuid
    ORDER BY r.sequence`, params: [['a'], replayable, 'u'] },
  ]);
});

test('listFailedWriteRequests drops the fact requests a later request recovered, with the master recovery statement', async () => {
  const rows = [{ id: 'f1', operation: 'extract_facts' }, { id: 'f2', operation: 'extract_facts' }, { id: 'p1', operation: 'put_page' }];
  const { raw, calls } = recorder([rows, [{ id: 'f2' }]]);
  expect((await s.listFailedWriteRequests(raw, ['a'], { replayable: [] })).map(row => row.id)).toEqual(['f1', 'p1']);
  expect(calls[1]).toEqual({ text: `SELECT r.id::text FROM persistence_requests r WHERE r.id = ANY($1::uuid[]) AND EXISTS (SELECT 1 FROM persistence_requests c WHERE r.operation='extract_facts' AND c.operation='extract_facts'
  AND c.source_id=r.source_id AND c.slug=r.slug AND c.state='committed' AND c.sequence>r.sequence
  AND COALESCE(c.intent->>'inputDigest', c.outcome->>'input_digest')=r.intent->>'inputDigest'
  AND COALESCE(c.intent->>'batchKey', c.outcome->>'batch_key') IS DISTINCT FROM r.intent->>'batchKey')`, params: [['f1', 'f2']] });
  const byId = recorder([rows]);
  expect((await s.listFailedWriteRequests(byId.raw, ['a'], { replayable: [], id: 'u' })).length).toBe(3);
  expect(byId.calls).toHaveLength(1);
});

test('listAccessReaderDrift keeps its master statement and bind vector', async () => {
  const { raw, calls } = recorder([[{ id: '4', source_id: 'src', slug: 'a' }]]);
  expect(await s.listAccessReaderDrift(raw, ['src'], 3)).toEqual([{ id: 4, source_id: 'src', slug: 'a' }]);
  expect(calls).toEqual([{ text: `SELECT id, source_id, slug FROM pages
        WHERE source_id = ANY($1::text[]) AND id > $2
          AND (frontmatter ? 'readable_by' OR page_readers IS NOT NULL)
          AND page_readers IS DISTINCT FROM gbrain_access_readers(frontmatter)
        ORDER BY id`, params: [['src'], 3] }]);
});

test('listSourceIncarnations keeps the preview-hash statement the repair callers sent (contact-rows.ts:42, split-facts.ts:79, timeline-order.ts:63, atom-fence-rows.ts:126, failed-writes.ts:490, frontmatter.ts:594)', async () => {
  const { raw, calls } = recorder([[{ id: 'a', incarnation: 'i' }]]);
  expect(await s.listSourceIncarnations(raw, ['a', 'b'])).toEqual([{ id: 'a', incarnation: 'i' }]);
  expect(calls).toEqual([{ text: 'SELECT id, incarnation::text AS incarnation FROM sources WHERE id=ANY($1::text[]) ORDER BY id', params: [['a', 'b']] }]);
});
