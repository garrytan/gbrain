/**
 * The typed withdrawal-date read of a facts fence (src/core/engine-sql/trust-withdrawals.ts `listFactWithdrawalDates`)
 * sends Postgres the statement text and binds preserveWithdrawnFenceRows (src/core/facts/withdrawal.ts) sent through
 * `executeRaw` before it was a member. A drift here changes a query plan or a result on Postgres alone, which PGLite
 * parity cannot see.
 *
 * Protects: the member's recorded text and params equal the old raw statement byte for byte, with the claims bound as
 * one JSON text of `{row_num, claim, visibility}` objects between the source and the subject, the earliest time read
 * back as text and turned into a Date, and no statement for no claims. Fails when the member reorders a clause,
 * renumbers a placeholder, adds or drops a fingerprint, or binds a value differently. No database: the engine runs on
 * the recording fake.
 */
import { expect, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';

function recordingEngine(rows: unknown[] = []) {
  const fake = makeFakeSql(() => rows as never);
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  return { engine, statements: () => fake.statements().map(s => ({ text: s.text, params: s.params })) };
}

const OLD_TEXT = `WITH incoming AS MATERIALIZED (SELECT i.visibility, gbrain_fact_fingerprint(i.claim) AS fp, gbrain_fact_fingerprint_v1(i.claim) AS fp_v1, i.row_num
        FROM jsonb_to_recordset($2::text::jsonb) AS i(row_num integer,claim text,visibility text))
      SELECT incoming.row_num, min(w.withdrawn_at)::text AS withdrawn_at FROM incoming
      JOIN fact_withdrawals w ON w.source_id=$1 AND w.visibility=incoming.visibility
        AND w.fact_hash IN (incoming.fp,incoming.fp_v1)
        AND ($3::text IS NULL OR w.subject = '*' OR w.subject = $3::text)
      GROUP BY incoming.row_num`;

test('listFactWithdrawalDates sends the old fence withdrawal-date statement', async () => {
  const { engine, statements } = recordingEngine();
  const claims = [{ row_num: 2, claim: 'Prefers email', visibility: 'world' }, { row_num: 1, claim: 'Has a budget', visibility: 'private' }];
  await engine.listFactWithdrawalDates('src-a', claims, 'people/a-example');
  await engine.listFactWithdrawalDates('src-a', claims, null);
  const params = '[{"row_num":2,"claim":"Prefers email","visibility":"world"},{"row_num":1,"claim":"Has a budget","visibility":"private"}]';
  expect(statements()).toEqual([
    { text: OLD_TEXT, params: ['src-a', params, 'people/a-example'] },
    { text: OLD_TEXT, params: ['src-a', params, null] },
  ]);
});

test('listFactWithdrawalDates turns the text time into a Date, and sends nothing for no claims', async () => {
  const { engine, statements } = recordingEngine([{ row_num: 2, withdrawn_at: '2026-03-01 10:00:00+00' }]);
  expect(await engine.listFactWithdrawalDates('src-a', [], 'people/a-example')).toEqual([]);
  expect(statements()).toEqual([]);
  const rows = await engine.listFactWithdrawalDates('src-a', [{ row_num: 2, claim: 'Prefers email', visibility: 'world' }], null);
  expect(rows.map(r => ({ row_num: r.row_num, at: r.withdrawn_at.toISOString() }))).toEqual([{ row_num: 2, at: '2026-03-01T10:00:00.000Z' }]);
});
