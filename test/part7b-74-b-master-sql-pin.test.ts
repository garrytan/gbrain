/**
 * Master SQL pin for part 7b area 74 group b. Every expected statement and bind vector below is the caller's text on
 * master 509054b0be (src/core/repair/conversation-labels.ts, redacted-facts.ts, extractor-facts.ts): the label and
 * redacted-fact statements were captured by running master's own functions against a recording engine, the rest copied
 * from master's source. None is generated from the helpers under test.
 * Where a helper renders its binds through renderFragment (statements whose text changed only in `$n` numbering, or master's `source IN ($n, $m)` becoming `source = ANY($n::text[])` under the engine-sql guard), the comparison inlines each bound value first (test/helpers/part7b-74-same-statements.ts), as area 7375 did.
 */
import { expect, test } from 'bun:test';
import { sameStatements } from './helpers/part7b-74-same-statements.ts';
import * as repair from '../src/core/engine-sql/part7b-74-b.ts';

type Call = { via: 'executeRaw' | 'query'; text: string; params: unknown[] };
function recorder(rows: unknown[][] = []) {
  const calls: Call[] = [];
  const exec = {
    executeRaw: async (text: string, params: unknown[] = []) => { calls.push({ via: 'executeRaw', text, params }); return rows.shift() ?? []; },
    query: async (text: string, params: unknown[] = []) => { calls.push({ via: 'query', text, params }); return { rows: [], affectedRows: 3 }; },
  };
  return { exec: exec as never, calls };
}
/** master's LABEL_LINE_SQL (conversation-labels.ts) as the captured bind. */
const LABEL_LINE = "(^|\\n)\\*\\*(attendees?|participants?|present|absent|invitees?|date|time|when|where|location|venue|duration|summary|agenda|notes?|subject|title|topics?|purpose|organi[sz]er|recording|transcript|meeting|action items?|next steps?|decisions?|key points?|takeaways?|outcomes?|status|owner|tags?|links?|source|type|context|background)[[:space:]]*:\\*\\*";
const TERMINAL = 'cli:extract-conversation-facts:terminal:v2';
const NON_EXTRACTABLE = 'cli:extract-conversation-facts:non-extractable:v2';
const SEGMENT = 'cli:extract-conversation-facts';
const args = { segmentSource: SEGMENT, labelLine: LABEL_LINE, terminalSource: TERMINAL, nonExtractableSource: NON_EXTRACTABLE };

test('listLabelFactCandidates keeps its master statement and bind vector', async () => {
  const { exec, calls } = recorder();
  await repair.listLabelFactCandidates(exec, ['s1', 's2'], 'notes/a', args);
  sameStatements(calls, [{ via: 'executeRaw', text: `
    SELECT f.id, f.source_id, f.source_markdown_slug AS slug, f.fact, f.context, f.entity_slug, f.visibility,
           f.superseded_by IS NOT NULL AS superseded,
           (EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = f.source_id AND w.visibility = f.visibility AND (w.subject='*' OR w.subject=f.entity_slug) AND w.fact_hash = fp.fp) OR EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = f.source_id AND w.visibility = f.visibility AND (w.subject='*' OR w.subject=f.entity_slug) AND w.fact_hash = fp.fp_v1)) AS withdrawn,
           EXISTS (SELECT 1 FROM facts g WHERE g.superseded_by=f.id) AS referenced,
           EXISTS (SELECT 1 FROM open_loops o WHERE o.fact_id=f.id) AS open_loop,
           EXISTS (SELECT 1 FROM facts o WHERE o.source_id=f.source_id AND o.source_markdown_slug=f.source_markdown_slug
             AND o.source IN ($3, $4) AND o.expired_at IS NULL AND o.context ~ 'extractor_version=[0-9]+$') AS outcome_stamped
      FROM facts f JOIN pages p ON p.source_id=f.source_id AND p.slug=f.source_markdown_slug AND p.deleted_at IS NULL
      CROSS JOIN LATERAL (SELECT gbrain_fact_fingerprint(f.fact) AS fp, gbrain_fact_fingerprint_v1(f.fact) AS fp_v1 OFFSET 0) fp
     WHERE f.source_id=ANY($1::text[]) AND f.source=$5 AND f.expired_at IS NULL
       AND ($2::text IS NULL OR f.source_markdown_slug=$2::text)
       AND (p.compiled_truth ~* $6 OR COALESCE(p.timeline,'') ~* $6)
     ORDER BY f.source_id, f.source_markdown_slug, f.id`, params: [["s1", "s2"], "notes/a", "cli:extract-conversation-facts:terminal:v2", "cli:extract-conversation-facts:non-extractable:v2", "cli:extract-conversation-facts", LABEL_LINE] }]);
});

test('listLabelFactCandidates binds a null slug as null', async () => {
  const { exec, calls } = recorder();
  await repair.listLabelFactCandidates(exec, ['s1'], null, args);
  // Master bound $2 (the slug) once and used it twice; the fragment binds it at each use, still as null.
  expect(calls[0]!.params).toEqual([[TERMINAL, NON_EXTRACTABLE], ['s1'], SEGMENT, null, null, LABEL_LINE, LABEL_LINE]);
});

test('countLabelFacts keeps its master statement and bind vector', async () => {
  const { exec, calls } = recorder();
  await repair.countLabelFacts(exec, ['s1'], 7, { ...args, contextLike: '%segment 1970-01-01%' });
  sameStatements(calls, [{ via: 'executeRaw', text: `SELECT f.id FROM facts f
      JOIN pages p ON p.source_id=f.source_id AND p.slug=f.source_markdown_slug AND p.deleted_at IS NULL
      CROSS JOIN LATERAL (SELECT gbrain_fact_fingerprint(f.fact) AS fp, gbrain_fact_fingerprint_v1(f.fact) AS fp_v1 OFFSET 0) fp
     WHERE f.source_id=ANY($1::text[]) AND f.source LIKE 'cli:extract-conversation-facts%' AND f.source=$2 AND f.expired_at IS NULL
       AND f.context LIKE $3 AND (p.compiled_truth ~* $4 OR COALESCE(p.timeline,'') ~* $4)
       AND NOT EXISTS (SELECT 1 FROM facts o WHERE o.source_id=f.source_id AND o.source_markdown_slug=f.source_markdown_slug
         AND o.source IN ($6, $7) AND o.expired_at IS NULL AND o.context ~ 'extractor_version=[0-9]+$')
       AND f.superseded_by IS NULL AND NOT EXISTS (SELECT 1 FROM facts g WHERE g.superseded_by=f.id)
       AND NOT EXISTS (SELECT 1 FROM open_loops l WHERE l.fact_id=f.id)
       AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id IS NOT DISTINCT FROM f.source_id AND w.visibility IS NOT DISTINCT FROM f.visibility AND (w.subject='*' OR w.subject=f.entity_slug) AND w.fact_hash = fp.fp) AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id IS NOT DISTINCT FROM f.source_id AND w.visibility IS NOT DISTINCT FROM f.visibility AND (w.subject='*' OR w.subject=f.entity_slug) AND w.fact_hash = fp.fp_v1)
     LIMIT $5`, params: [["s1"], "cli:extract-conversation-facts", "%segment 1970-01-01%", LABEL_LINE, 8, "cli:extract-conversation-facts:terminal:v2", "cli:extract-conversation-facts:non-extractable:v2"] }]);
});

test('listSegmentedLabelPages keeps its master statement and bind vector', async () => {
  const { exec, calls } = recorder();
  await repair.listSegmentedLabelPages(exec, ['s1'], args);
  sameStatements(calls, [{ via: 'executeRaw', text: `SELECT p.source_id, p.slug, count(*)::int AS n
        FROM facts f JOIN pages p ON p.source_id=f.source_id AND p.slug=f.source_markdown_slug AND p.deleted_at IS NULL
       WHERE f.source_id=ANY($1::text[]) AND f.source=$2 AND f.expired_at IS NULL AND p.body_storage='segmented'
         AND NOT EXISTS (SELECT 1 FROM facts o WHERE o.source_id=f.source_id AND o.source_markdown_slug=f.source_markdown_slug
           AND o.source IN ($3, $4) AND o.expired_at IS NULL AND o.context ~ 'extractor_version=[0-9]+$')
       GROUP BY p.id, p.source_id, p.slug ORDER BY p.id`, params: [['s1'], SEGMENT, TERMINAL, NON_EXTRACTABLE] }]);
});

test('hasActiveAuditMarker keeps its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[{ '?column?': 1 }]]);
  expect(await repair.hasActiveAuditMarker(exec, 's1', 'notes/a', [TERMINAL, 'cli:extract-conversation-facts:terminal'])).toBe(true);
  sameStatements(calls, [{ via: 'executeRaw', text: `SELECT 1 FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND source IN ($3,$4) AND expired_at IS NULL LIMIT 1`, params: ['s1', 'notes/a', TERMINAL, 'cli:extract-conversation-facts:terminal'] }]);
});

test('listRedactedFactCandidates keeps its master statement and bind vector', async () => {
  const { exec, calls } = recorder();
  await repair.listRedactedFactCandidates(exec, ['s1'], [3, 4]);
  expect(calls).toEqual([{ via: 'executeRaw', text: `
    SELECT f.id, f.source_id, f.fact, f.visibility, f.entity_slug, f.row_num, f.source_markdown_slug, f.context, f.source
      FROM facts f
     WHERE f.source_id=ANY($1::text[]) AND f.expired_at IS NULL AND f.superseded_by IS NULL
       AND f.fact LIKE '%[redacted%' AND ($2::bigint[] IS NULL OR f.id=ANY($2::bigint[]))
     ORDER BY f.source_id, f.id`, params: [["s1"], [3, 4]] }]);
  await repair.listRedactedFactCandidates(exec, ['s1'], null);
  expect(calls[1]!.params).toEqual([['s1'], null]);
});

test('restoreRedactedFactTexts keeps its master statement and bind vector (the JSON keys keep master order)', async () => {
  const { exec, calls } = recorder();
  await repair.restoreRedactedFactTexts(exec, 's1', [{ id: 5, from_text: 'a [redacted]', to_text: 'a b', visibility: 'world', entity_slug: null, source_markdown_slug: 'n/a', row_num: 2 }], 'restored: redacted-facts repair');
  expect(calls).toEqual([{ via: 'executeRaw', text: `UPDATE facts f
    SET fact=r.to_text, context=concat_ws(' | ', NULLIF(f.context,''), $3::text)
   FROM jsonb_to_recordset($2::text::jsonb) AS r(id bigint, from_text text, to_text text, visibility text, entity_slug text, source_markdown_slug text, row_num int)
  WHERE f.source_id=$1 AND f.id=r.id AND f.fact=r.from_text AND f.visibility=r.visibility AND f.entity_slug IS NOT DISTINCT FROM r.entity_slug
    AND f.source_markdown_slug IS NOT DISTINCT FROM r.source_markdown_slug AND f.expired_at IS NULL AND f.superseded_by IS NULL
    AND f.row_num IS NOT DISTINCT FROM r.row_num AND (r.row_num IS NULL OR f.source LIKE 'cli:extract-conversation-facts%')
  RETURNING f.id`, params: ["s1", "[{\"id\":5,\"from_text\":\"a [redacted]\",\"to_text\":\"a b\",\"visibility\":\"world\",\"entity_slug\":null,\"source_markdown_slug\":\"n/a\",\"row_num\":2}]", "restored: redacted-facts repair"] }]);
});

test('listProjectedFenceRows keeps its master statement and bind vector', async () => {
  const { exec, calls } = recorder();
  await repair.listProjectedFenceRows(exec, 's1', 'notes/a', [1, 2], ['x', 'y']);
  expect(calls).toEqual([{ via: 'executeRaw', text: `SELECT row_num FROM facts
    WHERE source_id=$1 AND source_markdown_slug=$2 AND expired_at IS NULL AND row_num=ANY($3::int[]) AND fact=ANY($4::text[])`, params: ['s1', 'notes/a', [1, 2], ['x', 'y']] }]);
});

test('listUnexpiredFactIds keeps its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[{ id: '9' }, { id: 4 }]]);
  expect(await repair.listUnexpiredFactIds(exec, [4, 9])).toEqual([4, 9]);
  expect(calls).toEqual([{ via: 'executeRaw', text: `SELECT id FROM facts WHERE id=ANY($1::bigint[]) AND expired_at IS NULL`, params: [[4, 9]] }]);
});

test('lockFactRows keeps its master statement and bind vector', async () => {
  const { exec, calls } = recorder();
  await repair.lockFactRows(exec, 's1', [4, 9]);
  expect(calls).toEqual([{ via: 'executeRaw', text: `SELECT id FROM facts WHERE source_id=$1 AND id=ANY($2::bigint[]) FOR UPDATE`, params: ['s1', [4, 9]] }]);
});

test('expireFactWithNote keeps its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[{ id: 4 }]]);
  expect(await repair.expireFactWithNote(exec, 's1', 4, 'note')).toBe(true);
  expect(calls).toEqual([{ via: 'executeRaw', text: `UPDATE facts SET expired_at=now(), context=concat_ws(' | ', NULLIF(context, ''), $3::text)
      WHERE source_id=$1 AND id=$2 AND expired_at IS NULL RETURNING id`, params: ['s1', 4, 'note'] }]);
});

test('expirePageFactsBySource keeps both master statements (two sources, then one) and their bind vectors', async () => {
  const { exec, calls } = recorder();
  expect(await repair.expirePageFactsBySource(exec, 's1', 'notes/a', [TERMINAL, 'legacy'])).toBe(3);
  expect(await repair.expirePageFactsBySource(exec, 's1', 'notes/a', [NON_EXTRACTABLE])).toBe(3);
  sameStatements(calls, [
    { via: 'query', text: `UPDATE facts SET expired_at=now() WHERE source_id=$1 AND source_markdown_slug=$2 AND source IN ($3,$4) AND expired_at IS NULL`, params: ['s1', 'notes/a', TERMINAL, 'legacy'] },
    { via: 'query', text: `UPDATE facts SET expired_at=now() WHERE source_id=$1 AND source_markdown_slug=$2 AND source=$3 AND expired_at IS NULL`, params: ['s1', 'notes/a', NON_EXTRACTABLE] },
  ]);
});

test('readMaxFactRowNum keeps its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[{ n: '7' }], [{ n: null }], []]);
  expect(await repair.readMaxFactRowNum(exec, 's1', 'notes/a')).toBe(7);
  expect(await repair.readMaxFactRowNum(exec, 's1', 'notes/a')).toBeNull();
  expect(await repair.readMaxFactRowNum(exec, 's1', 'notes/a')).toBeNull();
  expect(calls[0]).toEqual({ via: 'executeRaw', text: `SELECT max(row_num) AS n FROM facts WHERE source_id=$1 AND source_markdown_slug=$2`, params: ['s1', 'notes/a'] });
});

test('the spelled-out withdrawal SQL equals the builders master called', async () => {
  const { factFingerprintsLateralSql, isWithdrawnFactSql, notWithdrawnFactSql } = await import('../src/core/facts/withdrawal-join-sql.ts');
  const subjectSql = "(w.subject='*' OR w.subject=f.entity_slug)";
  expect(repair.LATERAL_FINGERPRINTS_SQL).toBe(factFingerprintsLateralSql('f', 'fp'));
  expect(repair.IS_WITHDRAWN_SQL).toBe(isWithdrawnFactSql({ subjectSql, fpExpr: 'fp.fp', fpV1Expr: 'fp.fp_v1' }));
  expect(repair.NOT_WITHDRAWN_DISTINCT_SQL).toBe(notWithdrawnFactSql({ subjectSql, fpExpr: 'fp.fp', fpV1Expr: 'fp.fp_v1', keyMatch: 'distinct' }));
});
