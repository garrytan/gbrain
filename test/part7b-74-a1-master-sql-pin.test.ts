import { expect, test } from 'bun:test';
import * as sql from '../src/core/engine-sql/part7b-74-a1.ts';

/**
 * Master SQL pins for the group a1 members (part 7b, 7.4): each text and bind vector is the statement the caller ran
 * through `executeRaw` on master 509054b0be (src/core/repair/agent-session-facts.ts, captured-facts.ts, facts-rehome.ts),
 * copied from that commit, never from the helper. Leading whitespace is the caller's own.
 */
type Raw = Parameters<typeof sql.listSessionFactTwins>[0];
type Call = { text: string; params: unknown[] | undefined };
function recorder(rows: unknown[][] = []): { raw: Raw; calls: Call[] } {
  const calls: Call[] = [];
  const raw = (async (text: string, params?: unknown[]) => { calls.push({ text, params }); return rows.shift() ?? []; }) as unknown as Raw;
  return { raw, calls };
}

test('listSessionFactsForClassification retains its master statement and bind vector', async () => {
  const { raw, calls } = recorder();
  await sql.listSessionFactsForClassification(raw, ['s'], ['l1', 'l2'], [1, 2]);
  expect(calls).toEqual([{ text: `
    SELECT f.id, f.source_id, f.source_session, f.fact, f.visibility, f.entity_slug, f.row_num, f.source_markdown_slug, f.attributed_to, f.context
      FROM facts f
     WHERE f.source_id=ANY($1::text[]) AND f.source=ANY($2::text[]) AND f.expired_at IS NULL AND f.superseded_by IS NULL
       AND (f.attributed_to IS NULL OR f.attributed_to='user') AND ($3::bigint[] IS NULL OR f.id=ANY($3::bigint[]))
     ORDER BY f.source_id, f.id`, params: [['s'], ['l1', 'l2'], [1, 2]] }]);
});

test('listSessionFactsForClassification without ids retains its master statement and bind vector', async () => {
  const { raw, calls } = recorder();
  await sql.listSessionFactsForClassification(raw, ['s'], ['l'], null);
  expect(calls).toEqual([{ text: `
    SELECT f.id, f.source_id, f.source_session, f.fact, f.visibility, f.entity_slug, f.row_num, f.source_markdown_slug, f.attributed_to, f.context
      FROM facts f
     WHERE f.source_id=ANY($1::text[]) AND f.source=ANY($2::text[]) AND f.expired_at IS NULL AND f.superseded_by IS NULL
       AND (f.attributed_to IS NULL OR f.attributed_to='user') AND ($3::bigint[] IS NULL OR f.id=ANY($3::bigint[]))
     ORDER BY f.source_id, f.id`, params: [['s'], ['l'], null] }]);
});

test('listSessionFactTwins retains its master statement and bind vector', async () => {
  const { raw, calls } = recorder();
  await sql.listSessionFactTwins(raw, [3, 4], ['l1']);
  expect(calls).toEqual([{ text: `
    SELECT f.id,
           EXISTS (SELECT 1 FROM facts a WHERE a.source_id=f.source_id AND a.visibility IN ('private','world') AND gbrain_fact_fingerprint(a.fact)=gbrain_fact_fingerprint(f.fact)
             AND a.id<>f.id AND a.expired_at IS NULL AND a.superseded_by IS NULL AND a.entity_slug IS NOT DISTINCT FROM f.entity_slug
             AND (a.attributed_to IS NULL OR a.attributed_to='user') AND COALESCE(a.source,'') <> ALL($2::text[])) AS owner_twin,
           ARRAY(SELECT DISTINCT COALESCE(a.source_session,'') FROM facts a WHERE a.source_id=f.source_id AND a.visibility IN ('private','world')
             AND gbrain_fact_fingerprint(a.fact)=gbrain_fact_fingerprint(f.fact) AND a.id<>f.id AND a.expired_at IS NULL AND a.superseded_by IS NULL
             AND a.entity_slug IS NOT DISTINCT FROM f.entity_slug AND (a.attributed_to IS NULL OR a.attributed_to='user') AND a.source=ANY($2::text[])) AS twin_sessions
      FROM facts f
     WHERE f.id=ANY($1::bigint[])`, params: [[3, 4], ['l1']] }]);
});

test('listAgentSessionTakeCandidates retains its master statement and bind vector', async () => {
  const { raw, calls } = recorder();
  await sql.listAgentSessionTakeCandidates(raw, ['s'], [9], 'mark');
  expect(calls).toEqual([{ text: `
    WITH contributing AS (
      SELECT f.consolidated_into AS take_id, array_agg(f.id ORDER BY f.id) AS fact_ids,
             COALESCE(array_agg(f.id ORDER BY f.id) FILTER (WHERE f.attributed_to IS NULL OR f.attributed_to='user'), '{}'::bigint[]) AS user_fact_ids,
             COALESCE(bool_or(f.attributed_to='other' AND position($3::text in COALESCE(f.context,''))>0), false) AS noted,
             min(f.consolidated_at) AS first_consolidated_at
        FROM facts f
       WHERE f.source_id=ANY($1::text[]) AND f.consolidated_into IS NOT NULL AND ($2::bigint[] IS NULL OR f.consolidated_into=ANY($2::bigint[]))
       GROUP BY f.consolidated_into)
    SELECT t.id, p.source_id, p.slug, t.row_num, t.claim, c.fact_ids, c.user_fact_ids, c.noted
      FROM contributing c JOIN takes t ON t.id=c.take_id JOIN pages p ON p.id=t.page_id
     WHERE p.source_id=ANY($1::text[]) AND t.kind='fact' AND t.holder='self' AND t.active AND t.resolved_at IS NULL
       AND t.created_at >= c.first_consolidated_at - interval '1 second'
     ORDER BY p.source_id, p.slug, t.id`, params: [['s'], [9], 'mark'] }]);
});

test('listAgentSessionTakeCandidates without ids retains its master statement and bind vector', async () => {
  const { raw, calls } = recorder();
  await sql.listAgentSessionTakeCandidates(raw, ['s'], null, 'mark');
  expect(calls).toEqual([{ text: `
    WITH contributing AS (
      SELECT f.consolidated_into AS take_id, array_agg(f.id ORDER BY f.id) AS fact_ids,
             COALESCE(array_agg(f.id ORDER BY f.id) FILTER (WHERE f.attributed_to IS NULL OR f.attributed_to='user'), '{}'::bigint[]) AS user_fact_ids,
             COALESCE(bool_or(f.attributed_to='other' AND position($3::text in COALESCE(f.context,''))>0), false) AS noted,
             min(f.consolidated_at) AS first_consolidated_at
        FROM facts f
       WHERE f.source_id=ANY($1::text[]) AND f.consolidated_into IS NOT NULL AND ($2::bigint[] IS NULL OR f.consolidated_into=ANY($2::bigint[]))
       GROUP BY f.consolidated_into)
    SELECT t.id, p.source_id, p.slug, t.row_num, t.claim, c.fact_ids, c.user_fact_ids, c.noted
      FROM contributing c JOIN takes t ON t.id=c.take_id JOIN pages p ON p.id=t.page_id
     WHERE p.source_id=ANY($1::text[]) AND t.kind='fact' AND t.holder='self' AND t.active AND t.resolved_at IS NULL
       AND t.created_at >= c.first_consolidated_at - interval '1 second'
     ORDER BY p.source_id, p.slug, t.id`, params: [['s'], null, 'mark'] }]);
});

test('listSettledSessionFacts retains its master statement and bind vector', async () => {
  const { raw, calls } = recorder();
  await sql.listSettledSessionFacts(raw, 's', [1, 2]);
  expect(calls).toEqual([{ text: `SELECT id, context FROM facts WHERE source_id=$1 AND id=ANY($2::bigint[]) AND attributed_to='other' AND expired_at IS NULL AND superseded_by IS NULL`, params: ['s', [1, 2]] }]);
});

test('listFenceRewriteRows retains its master statement and bind vector', async () => {
  const { raw, calls } = recorder();
  await sql.listFenceRewriteRows(raw, 's', [1, 2]);
  expect(calls).toEqual([{ text: `SELECT id, fact, row_num FROM facts WHERE source_id=$1 AND id=ANY($2::bigint[]) AND expired_at IS NULL`, params: ['s', [1, 2]] }]);
});

test('listOtherAttributedFactIds retains its master statement and bind vector', async () => {
  const { raw, calls } = recorder();
  await sql.listOtherAttributedFactIds(raw, 's', [1, 2]);
  expect(calls).toEqual([{ text: `SELECT id FROM facts WHERE source_id=$1 AND id=ANY($2::bigint[]) AND attributed_to='other'`, params: ['s', [1, 2]] }]);
});

test('listInactiveTakeIds retains its master statement and bind vector', async () => {
  const { raw, calls } = recorder();
  await sql.listInactiveTakeIds(raw, [5, 6]);
  expect(calls).toEqual([{ text: `SELECT id FROM takes WHERE id=ANY($1::bigint[]) AND active=false`, params: [[5, 6]] }]);
});

test('listExpiredFactIds retains its master statement and bind vector', async () => {
  const { raw, calls } = recorder();
  await sql.listExpiredFactIds(raw, 's', [1, 2]);
  expect(calls).toEqual([{ text: `SELECT id FROM facts WHERE source_id=$1 AND id=ANY($2::bigint[]) AND expired_at IS NOT NULL`, params: ['s', [1, 2]] }]);
});

test('listCapturedFactsForClassification retains its master statement and bind vector', async () => {
  const { raw, calls } = recorder();
  await sql.listCapturedFactsForClassification(raw, ['s'], ['l1'], [7]);
  expect(calls).toEqual([{ text: `
    SELECT f.id, f.source_id, f.source, f.source_session, f.fact, f.visibility, f.entity_slug, f.row_num, f.source_markdown_slug,
           gbrain_fact_fingerprint(f.fact) AS fingerprint,
           EXISTS (SELECT 1 FROM facts a WHERE a.source_id=f.source_id AND a.id<>f.id AND a.expired_at IS NULL
             AND a.visibility=f.visibility AND a.entity_slug IS NOT DISTINCT FROM f.entity_slug
             AND gbrain_fact_fingerprint(a.fact)=gbrain_fact_fingerprint(f.fact)
             AND COALESCE(a.source,'') <> ALL($2::text[])) AS legit_twin
      FROM facts f
     WHERE f.source_id=ANY($1::text[]) AND f.source=ANY($2::text[]) AND f.expired_at IS NULL AND f.superseded_by IS NULL
       AND ($3::bigint[] IS NULL OR f.id=ANY($3::bigint[]))
     ORDER BY f.source_id, f.id`, params: [['s'], ['l1'], [7]] }]);
});

test('listPagelessEntityFacts retains its master statement and bind vector', async () => {
  const { raw, calls } = recorder();
  await sql.listPagelessEntityFacts(raw, ['s', 't']);
  expect(calls).toEqual([{ text: `
    SELECT f.source_id, f.entity_slug AS slug,
           array_agg(f.id ORDER BY f.id) FILTER (WHERE f.row_num IS NULL) AS ids,
           count(*) FILTER (WHERE f.row_num IS NOT NULL) AS fenced
      FROM facts f
     WHERE f.source_id = ANY($1::text[]) AND f.entity_slug IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL)
     GROUP BY f.source_id, f.entity_slug
     ORDER BY f.source_id, f.entity_slug`, params: [['s', 't']] }]);
});

test('readEntityRehomeState retains its master statement and bind vector', async () => {
  const { raw, calls } = recorder();
  await sql.readEntityRehomeState(raw, 's', 'from', 'to');
  expect(calls).toEqual([{ text: `
        SELECT EXISTS (SELECT 1 FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL) AS from_live,
               EXISTS (SELECT 1 FROM pages WHERE source_id = $1 AND slug = $3 AND deleted_at IS NULL) AS to_live,
               (SELECT array_agg(id ORDER BY id) FROM facts WHERE source_id = $1 AND entity_slug = $2 AND row_num IS NULL) AS ids`, params: ['s', 'from', 'to'] }]);
});

test('readRepairBrainId retains its master statement and bind vector', async () => {
  const { raw, calls } = recorder();
  await sql.readRepairBrainId(raw);
  expect(calls).toEqual([{ text: `SELECT brain_id FROM persistence_brain WHERE singleton=1`, params: undefined }]);
});

test('readEntityRehomeState answers null when no row answers and the first row otherwise', async () => {
  expect(await sql.readEntityRehomeState(recorder([[]]).raw, 's', 'a', 'b')).toBeNull();
  const row = { from_live: false, to_live: true, ids: [1] };
  expect(await sql.readEntityRehomeState(recorder([[row, { ...row, ids: null }]]).raw, 's', 'a', 'b')).toEqual(row);
});

test('readRepairBrainId answers the brain id, or null for no row, and lets an error through for the caller to read as no id', async () => {
  expect(await sql.readRepairBrainId(recorder([[{ brain_id: 'b1' }]]).raw)).toBe('b1');
  expect(await sql.readRepairBrainId(recorder([[]]).raw)).toBeNull();
  const failing = (async () => { throw new Error('relation does not exist'); }) as unknown as Raw;
  await expect(sql.readRepairBrainId(failing)).rejects.toThrow('relation does not exist');
});
