/**
 * Part 7b 7.6: the exact master SQL text and bind vector each moved statement must keep. The texts below were copied
 * out of the callers at master 509054b0be (takes-horizon.ts, forecast-journal.ts, cycle/dream-write-deferral.ts and
 * cycle/synthesize-postprocess.ts, where each ran through `engine.executeRaw`), never produced from the helpers.
 */
import { expect, test } from 'bun:test';
import * as journal from '../src/core/engine-sql/part7b-76.ts';
import type { SqlExecutor } from '../src/core/engine-sql/executor.ts';
import { ownerOnlyTakeAllowedSql, privatePagesFilterForCaller } from '../src/core/search/private-visibility.ts';

type Call = { text: string; params: unknown[] };
function recorder(rows: unknown[][] = []): { exec: SqlExecutor; calls: Call[] } {
  const calls: Call[] = [];
  const exec = { executeRaw: async (text: string, params: unknown[] = []) => { calls.push({ text, params }); return rows.shift() ?? []; } } as unknown as SqlExecutor;
  return { exec, calls };
}

test('readTakeClaim retains its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[{"claim": "c"}]]);
  await journal.readTakeClaim(exec, 7);
  expect(calls).toEqual([{ text: `SELECT claim FROM takes WHERE id = $1`, params: [7] }]);
});

test('upsertTakeHorizon retains its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[]]);
  await journal.upsertTakeHorizon(exec, { takeId: 7, claimSha256: 'sha', horizonDate: '2026-12-31', basis: 'owner' });
  expect(calls).toEqual([{ text: `INSERT INTO take_horizons (take_id, claim_sha256, horizon_date, basis, set_at)
     VALUES ($1, $2, $3::date, $4, now())
     ON CONFLICT (take_id) DO UPDATE SET claim_sha256 = EXCLUDED.claim_sha256, horizon_date = EXCLUDED.horizon_date,
       basis = EXCLUDED.basis, set_at = EXCLUDED.set_at`, params: [7, 'sha', '2026-12-31', 'owner'] }]);
});

test('deleteTakeHorizon retains its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[{"take_id": 7}]]);
  await journal.deleteTakeHorizon(exec, 7);
  expect(calls).toEqual([{ text: `DELETE FROM take_horizons WHERE take_id = $1 RETURNING take_id`, params: [7] }]);
});

test('listTakeHorizons retains its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[]]);
  await journal.listTakeHorizons(exec, [7, 8]);
  expect(calls).toEqual([{ text: `SELECT h.take_id, h.horizon_date::text AS horizon_date, h.basis, h.set_at, h.claim_sha256, t.claim
       FROM take_horizons h JOIN takes t ON t.id = h.take_id
      WHERE ($1::bigint[] IS NULL OR h.take_id = ANY($1::bigint[]))`, params: [[7, 8]] }]);
});

test('listHorizonScanRows retains its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[]]);
  await journal.listHorizonScanRows(exec, 'src');
  expect(calls).toEqual([{ text: `SELECT t.id, t.claim, t.since_date, h.basis, h.claim_sha256, h.horizon_date::text AS horizon_date
       FROM takes t JOIN pages p ON p.id = t.page_id LEFT JOIN take_horizons h ON h.take_id = t.id
      WHERE p.deleted_at IS NULL AND ($1::text IS NULL OR p.source_id = $1)
      ORDER BY t.id`, params: ['src'] }]);
});

const PREDICTIONS_SQL = (privacy: string) => `SELECT t.id, p.source_id, p.slug AS page_slug, t.row_num, t.claim, t.kind, t.holder, t.weight, t.since_date,
            t.resolved_quality, t.resolved_at, t.resolved_by, t.resolved_source
       FROM takes t JOIN pages p ON p.id = t.page_id JOIN sources s ON s.id = p.source_id
      WHERE NOT s.archived AND p.deleted_at IS NULL AND t.active AND t.kind <> 'fact'
        ${privacy}
        AND ($1::text[] IS NULL OR p.source_id = ANY($1::text[]))
        AND ($2::text[] IS NULL OR t.holder = ANY($2::text[]))
        AND ($3::text IS NULL OR left(p.slug, length($3)) = $3)
        AND ($4::text IS NULL OR t.since_date >= $4)
        AND ($5::text IS NULL OR t.since_date <= $5)
      ORDER BY p.source_id, p.slug, t.row_num`;

// Master 5a597ea2db (#11642) joined the source to drop archived sources and added the caller's page and owner-only take policy.
test('readForecastPredictions retains its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[]]);
  await journal.readForecastPredictions(exec, { sourceIds: ['a'], holders: ['h'], about: 'people/', since: '2024-01-01', until: '2025-01-01' });
  expect(calls).toEqual([{ text: PREDICTIONS_SQL(''), params: [['a'], ['h'], 'people/', '2024-01-01', '2025-01-01'] }]);
});

test('readForecastPredictions with excludePrivate adds master\'s page and owner-only take policy for the caller', async () => {
  const { exec, calls } = recorder([[]]);
  await journal.readForecastPredictions(exec, { sourceIds: null, holders: [], about: null, since: null, until: null, excludePrivate: true });
  expect(calls).toEqual([{ text: PREDICTIONS_SQL(`AND ${privatePagesFilterForCaller('p')}${ownerOnlyTakeAllowedSql('t')}`), params: [null, [], null, null, null] }]);
});

test('readPredictionLedgerEvents retains its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[]]);
  await journal.readPredictionLedgerEvents(exec, ['a'], ['s']);
  expect(calls).toEqual([{ text: `SELECT l.source_id, l.slug, e.event_type, e.subject_key, e.recorded_at AS at
       FROM belief_page_lifetimes l
       JOIN sources s ON s.id = l.source_id AND s.incarnation = l.source_incarnation
       JOIN belief_events e ON e.source_id = l.source_id AND e.source_incarnation = l.source_incarnation AND e.page_lifetime = l.page_lifetime
      WHERE l.ended_at IS NULL AND l.source_id = ANY($1::text[]) AND l.slug = ANY($2::text[]) AND e.origin <> 'backfill'
        AND (e.subject_kind = 'take' OR (e.event_type = 'page.published' AND e.value->>'revision_before' IS NULL))
      ORDER BY e.id`, params: [['a'], ['s']] }]);
});

test('readLatestTakeGrades retains its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[]]);
  await journal.readLatestTakeGrades(exec, [7, 8]);
  expect(calls).toEqual([{ text: `SELECT DISTINCT ON (take_id) take_id, verdict, confidence, applied, judge_model_id, prompt_version, graded_at
         FROM take_grade_cache WHERE take_id = ANY($1::bigint[]) ORDER BY take_id, graded_at DESC`, params: [[7, 8]] }]);
});

test('readDreamDeferralReceipt retains its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[]]);
  await journal.readDreamDeferralReceipt(exec, 'id');
  expect(calls).toEqual([{ text: `SELECT state, error_code, error_message FROM persistence_requests WHERE id=$1::uuid`, params: ['id'] }]);
});

test('listLaterPersistenceRequests retains its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[]]);
  await journal.listLaterPersistenceRequests(exec, 'src', 'inc', 'slug', 9);
  expect(calls).toEqual([{ text: `SELECT * FROM persistence_requests
      WHERE source_id=$1 AND source_incarnation=$2 AND slug=$3 AND sequence > $4
        AND state IN ('queued','running','recovering','committed')
      ORDER BY sequence`, params: ['src', 'inc', 'slug', 9] }]);
});

test('listCommittedOutputRequests retains its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[]]);
  await journal.listCommittedOutputRequests(exec, ['r1'], 'src', 'inc');
  expect(calls).toEqual([{ text: `SELECT row_to_json(p) AS request FROM persistence_requests p
      WHERE p.source_id=$2 AND p.request_id=ANY($1::uuid[]) AND p.source_incarnation=$3
        AND p.operation='put_page' AND p.state='committed'
      ORDER BY p.sequence DESC`, params: [['r1'], 'src', 'inc'] }]);
});

test('a null take list and a null source bind as null, not as an empty array', async () => {
  const { exec, calls } = recorder([[], []]);
  await journal.listTakeHorizons(exec, null);
  await journal.listHorizonScanRows(exec, null);
  expect(calls.map(call => call.params)).toEqual([[null], [null]]);
});
