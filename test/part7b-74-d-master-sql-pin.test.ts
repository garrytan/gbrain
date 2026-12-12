import { expect, test } from 'bun:test';
import { deleteOrphanedFenceHoldRow } from '../src/core/engine-sql/fence-holds.ts';
import { listLivePageIdsBySlugs, listLiveSlugSources, listRetainedVersionBodies, listSegmentedPageSlugs, readPageInlineBody, readPageSourcePath, restoreUnwithdrawnFact }
  from '../src/core/engine-sql/part7b-74-d.ts';
import { sameStatements } from './helpers/part7b-74-same-statements.ts';

/**
 * The statements and binds group d's helpers send, pinned against the repair callers of master 509054b0be (their text is
 * copied below, each beside the caller that ran it): duplicate-facts, extractor-facts, fences, redacted-facts,
 * slug-conflicts and unwithdrawn-facts (src/core/repair), and dropOrphanedFenceHold (src/core/generations/repair.ts).
 * Binds are compared as inlined values, so a helper may number or build its parameters as it likes.
 */
type Call = { text: string; params: unknown[] };
function recorder(rows: unknown[][] = []) {
  const calls: Call[] = [];
  const raw = { executeRaw: async (text: string, params: unknown[] = []) => { calls.push({ text, params }); return rows.shift() ?? []; } };
  return { raw: raw as never, exec: raw.executeRaw as never, calls };
}

test('listSegmentedPageSlugs sends duplicate-facts\' unnest join with the sources and slugs as two parallel arrays', async () => {
  const { raw, calls } = recorder([[{ source_id: 'default', slug: 'notes/a' }]]);
  expect(await listSegmentedPageSlugs(raw, [['default', 'notes/a'], ['other', 'notes/b']])).toEqual([{ source_id: 'default', slug: 'notes/a' }]);
  sameStatements(calls, [{ text: `SELECT p.source_id, p.slug FROM pages p
    JOIN unnest($1::text[], $2::text[]) AS t(source_id, slug) ON p.source_id = t.source_id AND p.slug = t.slug
    WHERE p.body_storage = 'segmented' AND p.deleted_at IS NULL`, params: [['default', 'other'], ['notes/a', 'notes/b']] }]);
});

test('listLivePageIdsBySlugs sends extractor-facts\' page id read and reads the ids as numbers', async () => {
  const { raw, calls } = recorder([[{ id: '7', source_id: 'default', slug: 'notes/a' }]]);
  expect(await listLivePageIdsBySlugs(raw, ['default'], ['notes/a', 'notes/b'])).toEqual([{ id: 7, source_id: 'default', slug: 'notes/a' }]);
  sameStatements(calls, [{ text: 'SELECT id, source_id, slug FROM pages WHERE source_id=ANY($1::text[]) AND slug=ANY($2::text[]) AND deleted_at IS NULL', params: [['default'], ['notes/a', 'notes/b']] }]);
});

test('listLiveSlugSources sends fences\' slug lookup and answers the source ids in source order', async () => {
  const { raw, calls } = recorder([[{ source_id: 'b' }, { source_id: 'a' }]]);
  expect(await listLiveSlugSources(raw, 'notes/a', ['a', 'b'])).toEqual(['a', 'b']);
  sameStatements(calls, [{ text: 'SELECT source_id FROM pages WHERE slug=$1 AND source_id=ANY($2::text[]) AND deleted_at IS NULL', params: ['notes/a', ['a', 'b']] }]);
});

test('listRetainedVersionBodies sends redacted-facts\' newest-first version read with the limit in the text', async () => {
  const { raw, calls } = recorder([[{ id: '9', compiled_truth: 'body' }]]);
  expect(await listRetainedVersionBodies(raw, 4, 50)).toEqual([{ id: 9, compiled_truth: 'body' }]);
  sameStatements(calls, [{ text: `SELECT id, compiled_truth FROM page_versions
    WHERE page_id=$1 AND compiled_truth IS NOT NULL ORDER BY id DESC LIMIT 50`, params: [4] }]);
});

test('readPageSourcePath sends slug-conflicts\' source path read and answers the first row or null', async () => {
  const { raw, calls } = recorder([[{ source_path: 'a.md' }], []]);
  expect(await readPageSourcePath(raw, 'default', 'notes/a')).toEqual({ source_path: 'a.md' });
  expect(await readPageSourcePath(raw, 'default', 'notes/none')).toBeNull();
  sameStatements(calls.slice(0, 1), [{ text: 'SELECT source_path FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL LIMIT 1', params: ['default', 'notes/a'] }]);
});

test('readPageInlineBody sends unwithdrawn-facts\' page body read by id and answers the row or null', async () => {
  const { raw, calls } = recorder([[{ id: '3', compiled_truth: 'x', timeline: null, body_storage: 'inline' }], []]);
  expect(await readPageInlineBody(raw, 3)).toEqual({ id: 3, compiled_truth: 'x', timeline: null, body_storage: 'inline' });
  expect(await readPageInlineBody(raw, 4)).toBeNull();
  sameStatements(calls.slice(0, 1), [{ text: `SELECT id, CASE WHEN body_storage = 'segmented' THEN NULL ELSE compiled_truth END AS compiled_truth,
        CASE WHEN body_storage = 'segmented' THEN NULL ELSE timeline END AS timeline, body_storage FROM pages WHERE id = $1`, params: [3] }]);
});

test('restoreUnwithdrawnFact sends unwithdrawn-facts\' restore update with the eleven binds in master\'s order and answers whether a row came back', async () => {
  const { raw, calls } = recorder([[{ id: 5 }], []]);
  const preimage = { id: 5, row_num: 2, fact: 'A claim', visibility: 'world', expired_at: null, valid_until: '2027-01-01T00:00:00+00:00', superseded_by: 8, consolidated_at: null, consolidated_into: 9, entity_slug: null, attributed_to: null };
  const args = { sourceId: 'default', slug: 'notes/a', id: 5, retiredAt: '2026-01-01T00:00:00.000000Z', preimage };
  expect(await restoreUnwithdrawnFact(raw, args)).toBe(true);
  expect(await restoreUnwithdrawnFact(raw, args)).toBe(false);
  sameStatements(calls.slice(0, 1), [{ text: `UPDATE facts f SET expired_at=$4::timestamptz, valid_until=$5::timestamptz, superseded_by=$6::bigint,
        consolidated_at=$7::timestamptz, consolidated_into=$8::bigint,
        row_num=CASE WHEN NOT EXISTS (SELECT 1 FROM facts o WHERE o.source_id=f.source_id AND o.source_markdown_slug=$10 AND o.row_num=$9::integer) THEN $9::integer
          ELSE (SELECT COALESCE(max(o.row_num), 0) + 1 FROM facts o WHERE o.source_id=f.source_id AND o.source_markdown_slug=$10) END
      WHERE f.source_id=$1 AND f.id=$2::bigint AND f.fact=$3 AND f.row_num IS NULL AND f.superseded_by IS NULL AND to_char(f.expired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')=$11
      RETURNING f.id`,
  params: ['default', 5, 'A claim', null, '2027-01-01T00:00:00+00:00', 8, null, 9, 2, 'notes/a', '2026-01-01T00:00:00.000000Z'] }]);
});

test('deleteOrphanedFenceHoldRow sends dropOrphanedFenceHold\'s guarded delete, whose predicate is the orphan listing\'s', async () => {
  const { exec, calls } = recorder([[{ id: 1 }], []]);
  const row = { id: 1, sourceId: 'default', kind: 'fact_fence', ownerKey: 'page:gone', holdId: 'h1' };
  expect(await deleteOrphanedFenceHoldRow(exec, row)).toBe(true);
  expect(await deleteOrphanedFenceHoldRow(exec, row)).toBe(false);
  sameStatements(calls.slice(0, 1), [{ text: `DELETE FROM derived_generations g
      WHERE g.id = $1 AND g.source_id = $2 AND g.kind = $3
        AND g.owner_key = $4 AND g.hold_id = $5
        AND g.state = 'held'
      AND starts_with(g.owner_key, 'page:')
      AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = g.source_id AND p.slug = substring(g.owner_key from 6))
      AND (g.kind <> 'fact_fence' OR NOT EXISTS (
        SELECT 1 FROM facts f
         WHERE f.source_id = g.source_id
           AND f.source_markdown_slug = substring(g.owner_key from 6)
           AND f.expired_at IS NULL AND f.superseded_by IS NULL
      ))
      RETURNING g.id`, params: [1, 'default', 'fact_fence', 'page:gone', 'h1'] }]);
});
