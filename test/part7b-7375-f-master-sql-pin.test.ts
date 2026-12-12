import { expect, test } from 'bun:test';
import * as scans from '../src/core/engine-sql/part7b-7375-f.ts';
import { sameStatements } from './helpers/same-statements.ts';

/**
 * Master SQL pins for the group f members (7.5 fence and timeline scans). Each text and bind vector below is copied from
 * the caller at master 509054b0be (`git show 509054b0be:<caller>`), never from the helper:
 *   contact-rows.ts scan, split-facts.ts plan, atom-fence-rows.ts findAtomFenceRows, timeline-order.ts scan,
 *   timeline-comments.ts markupRows and plan, connector-fences.ts candidates and segmentedCandidates.
 * Two differences are deliberate and pinned as such. The connector kind list master spliced as `IN ('google',...)` binds as
 * `= ANY($2::text[])`: the repository guard check:engine-sql-dynamic (rule 4, no expanded IN list in src/core/engine-sql)
 * forbids master's form, and the rows are the same. The segmented connector read also selects the (null) body columns so
 * both branches answer one row shape. The master `LIMIT ${BATCH}` literal stays a literal (`LIMIT 200`); because the guard
 * (rule 3) forbids literal `$n` in a composed string, the statement is built with sqlFragment, which numbers the repeated
 * slug list `$3`, `$4`, `$5`, so these two pins compare statements with the binds inlined (same-statements helper).
 */
type Raw = Parameters<typeof scans.listContactRowPages>[0];
type Call = { text: string; params: unknown[] };
function recorder(rows: unknown[][] = []): { raw: Raw; calls: Call[] } {
  const calls: Call[] = [];
  const raw = (async (text: string, params: unknown[] = [], opts?: unknown) => { calls.push({ text, params, ...(opts ? { opts } : {}) } as Call); return rows.shift() ?? []; }) as unknown as Raw;
  return { raw, calls };
}

test('listContactRowPages keeps contact-rows.ts scan text with its LIMIT 200 literal', async () => {
  const { raw, calls } = recorder([[{ id: '4', source_id: 'default', slug: 'people/a' }]]);
  const rows = await scans.listContactRowPages(raw, ['default'], { afterId: 3, limit: 200, slugs: ['people/a'] });
  const master = `SELECT id, source_id, slug FROM pages
        WHERE source_id=ANY($1::text[]) AND deleted_at IS NULL AND body_storage='inline' AND id>$2
          AND CASE WHEN jsonb_typeof(frontmatter->'contacts')='array' THEN jsonb_array_length(frontmatter->'contacts') ELSE 0 END>1
          AND (cardinality($3::text[])=0 OR slug=ANY($3::text[]))
        ORDER BY id LIMIT 200`;
  expect(calls[0]!.text).toContain('LIMIT 200');
  sameStatements(calls, [{ text: master, params: [['default'], 3, ['people/a']] }]);
  expect(rows).toEqual([{ id: 4, source_id: 'default', slug: 'people/a' }]);
});

test('listSplitFactsPages keeps split-facts.ts plan texts and binds', async () => {
  const { raw, calls } = recorder([[{ id: 7, source_id: 'default', slug: 'notes/a' }], [{ source_id: 'default', slug: 'notes/b' }]]);
  const pages = await scans.listSplitFactsPages(raw, ['default', 'work']);
  expect(calls).toEqual([
    { text: `SELECT id, source_id, slug FROM pages
        WHERE source_id=ANY($1::text[]) AND deleted_at IS NULL AND compiled_truth LIKE '%gbrain:facts:begin%' AND timeline LIKE '%gbrain:facts:begin%' ORDER BY id`,
    params: [['default', 'work']] },
    { text: `SELECT p.source_id, p.slug FROM pages p
      WHERE p.source_id=ANY($1::text[]) AND p.deleted_at IS NULL AND p.body_storage='segmented'
        AND EXISTS (SELECT 1 FROM page_body_manifest m WHERE m.page_id=p.id AND m.gen_to IS NULL AND m.staging_id IS NULL AND m.region='truth'
          AND m.protected_regions @> '[{"kind":"facts"}]'::jsonb)
        AND EXISTS (SELECT 1 FROM page_body_manifest m WHERE m.page_id=p.id AND m.gen_to IS NULL AND m.staging_id IS NULL AND m.region='timeline'
          AND m.protected_regions @> '[{"kind":"facts"}]'::jsonb)
      ORDER BY p.id`, params: [['default', 'work']] },
  ]);
  expect(pages).toEqual({ inline: [{ id: 7, source_id: 'default', slug: 'notes/a' }], segmented: [{ source_id: 'default', slug: 'notes/b' }] });
});

const ATOM_MASTER = `SELECT a.id, a.source_id, a.slug, a.knowledge_revision::text AS revision,
              concat_ws(E'\\n', a.title, a.compiled_truth, a.frontmatter->>'source_quote') AS text,
              o.id AS origin_id, o.slug AS origin_slug, o.content_hash AS origin_hash, o.compiled_truth IS NULL AS origin_unread
         FROM pages a
         JOIN pages o ON o.source_id=a.source_id AND o.slug=a.frontmatter->>'source_slug' AND o.deleted_at IS NULL
        WHERE a.source_id=ANY($1::text[]) AND a.type='atom' AND a.deleted_at IS NULL AND a.frontmatter->>'visibility'='world'
          AND ($2::int IS NULL OR a.id=$2::int) AND a.id>$3
          AND (o.compiled_truth IS NULL OR strpos(o.compiled_truth, 'gbrain:facts:begin')>0 OR strpos(o.compiled_truth, 'gbrain:takes:begin')>0)
        ORDER BY a.id LIMIT $4`;

test('listAtomFenceCandidates keeps atom-fence-rows.ts text, binds and statement bound', async () => {
  const { raw, calls } = recorder([[{ id: '5', source_id: 'default', slug: 'atoms/a', revision: 'r', text: 't', origin_id: '2', origin_slug: 'notes/o', origin_hash: 'h', origin_unread: false }], []]);
  const rows = await scans.listAtomFenceCandidates(raw, ['default'], { atomId: null, afterId: 0, limit: 500, timeoutMs: 1500 });
  await scans.listAtomFenceCandidates(raw, ['default'], { atomId: 5, afterId: 4, limit: 500 });
  expect(calls).toEqual([
    { text: ATOM_MASTER, params: [['default'], null, 0, 500], opts: { timeoutMs: 1500 } } as Call,
    { text: ATOM_MASTER, params: [['default'], 5, 4, 500] },
  ]);
  expect(rows[0]).toMatchObject({ id: 5, origin_id: 2, origin_unread: false });
});

test('listPageTruths keeps atom-fence-rows.ts text, binds and statement bound', async () => {
  const { raw, calls } = recorder([[{ id: '2', body: 'x' }], []]);
  expect(await scans.listPageTruths(raw, [2, 3], 1500)).toEqual([{ id: 2, body: 'x' }]);
  await scans.listPageTruths(raw, [2]);
  const text = 'SELECT id, compiled_truth AS body FROM pages WHERE id=ANY($1::int[])';
  expect(calls).toEqual([{ text, params: [[2, 3]], opts: { timeoutMs: 1500 } } as Call, { text, params: [[2]] }]);
});

const MARKUP = `(t.summary LIKE '%<!--%' OR t.summary LIKE '%-->%' OR t.source LIKE '%<!--%' OR t.source LIKE '%-->%'
  OR t.detail LIKE '%<!--%' OR t.detail LIKE '%-->%')`;
const markupSql = (where: string) => `SELECT t.id, t.page_id, p.source_id, p.slug, t.date::text AS date, t.source, t.summary, t.detail, p.body_storage
    FROM timeline_entries t JOIN pages p ON p.id=t.page_id
    WHERE t.event_page_id IS NULL AND p.deleted_at IS NULL AND ${MARKUP} AND ${where} ORDER BY t.page_id, t.id`;

test('listTimelineMarkupRows keeps timeline-comments.ts markupRows text and binds for both scopes', async () => {
  const { raw, calls } = recorder([[{ id: '1', page_id: '9', source_id: 'default', slug: 'a', date: '2026-01-02', source: '', summary: '<!-- x -->', detail: '', body_storage: 'inline' }], []]);
  const rows = await scans.listTimelineMarkupRows(raw, { sourceIds: ['default'], afterId: 6 });
  await scans.listTimelineMarkupRows(raw, { pageId: 9 });
  expect(calls).toEqual([
    { text: markupSql('p.source_id=ANY($1::text[]) AND p.id>$2'), params: [['default'], 6] },
    { text: markupSql('t.page_id=$1'), params: [9] },
  ]);
  expect(rows[0]).toMatchObject({ id: 1, page_id: 9 });
});

test('listMaterializedMarkerPages keeps timeline-comments.ts plan text and binds', async () => {
  const { raw, calls } = recorder([[{ id: '3', source_id: 'default', slug: 'a', compiled_truth: '', timeline: null }]]);
  expect(await scans.listMaterializedMarkerPages(raw, ['default'], 2)).toEqual([{ id: 3, source_id: 'default', slug: 'a', compiled_truth: '', timeline: null }]);
  expect(calls).toEqual([{ text: `SELECT id, source_id, slug, compiled_truth, timeline FROM pages WHERE source_id=ANY($1::text[]) AND deleted_at IS NULL AND id>$2
         AND (compiled_truth LIKE '%gbrain:materialized%' OR timeline LIKE '%gbrain:materialized%') ORDER BY id`, params: [['default'], 2] }]);
});

test('listDateBulletPages keeps timeline-order.ts scan text with its LIMIT 200 literal', async () => {
  const { raw, calls } = recorder([[]]);
  await scans.listDateBulletPages(raw, ['default'], 4, [], 200);
  const master = `SELECT id, source_id, slug, compiled_truth, timeline FROM pages
        WHERE source_id=ANY($1::text[]) AND deleted_at IS NULL AND body_storage='inline' AND id>$2
          AND (timeline LIKE '%- **____-__-__**%' OR compiled_truth LIKE '%- **____-__-__**%')
          AND (cardinality($3::text[])=0 OR slug=ANY($3::text[]))
        ORDER BY id LIMIT 200`;
  expect(calls[0]!.text).toContain('LIMIT 200');
  sameStatements(calls, [{ text: master, params: [['default'], 4, []] }]);
});

test('listConnectorFencePages keeps connector-fences.ts text apart from the two pinned differences', async () => {
  const { raw, calls } = recorder([[], []]);
  await scans.listConnectorFencePages(raw, ['default'], ['google', 'github'], false);
  await scans.listConnectorFencePages(raw, ['default'], ['google', 'github'], true);
  const masterInline = `SELECT p.id,p.source_id,p.slug,p.compiled_truth,p.timeline FROM pages p JOIN sources s ON s.id=p.source_id
    WHERE p.source_id=ANY($1::text[]) AND p.deleted_at IS NULL AND s.config->>'kind' IN ('google','github')
      AND (p.timeline LIKE '%gbrain:facts:%' OR p.timeline LIKE '%gbrain:takes:%') ORDER BY p.id`;
  const masterSegmented = `SELECT p.id,p.source_id,p.slug FROM pages p JOIN sources s ON s.id=p.source_id
    WHERE p.source_id=ANY($1::text[]) AND p.deleted_at IS NULL AND s.config->>'kind' IN ('google','github') AND p.body_storage='segmented' ORDER BY p.id`;
  const bound = (text: string) => text.replace("= ANY($2::text[])", "IN ('google','github')").replace('p.id,p.source_id,p.slug,p.compiled_truth,p.timeline FROM', 'p.id,p.source_id,p.slug FROM');
  expect(calls[0]!.text).toBe(masterInline.replace("IN ('google','github')", '= ANY($2::text[])'));
  expect(bound(calls[1]!.text)).toBe(masterSegmented);
  expect(calls.map(call => call.params)).toEqual([[['default'], ['google', 'github']], [['default'], ['google', 'github']]]);
});
