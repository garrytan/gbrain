/**
 * queryHealthIndicators() `pending_writes_later_failed`: join the request log
 * to persistence_requests on the uuid request_id via the replay index
 * (persistence_requests_replay_id), guarding the text->uuid cast so malformed
 * or missing write_request_id params never throw and never match.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { queryHealthIndicators } from '../src/commands/serve-http-admin-api.ts';

const ID = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const INCARNATION = '40000000-0000-4000-8000-000000000001';

let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => { await resetPgliteState(engine); });

async function insertRequest(requestId: string, state: string) {
  await engine.executeRaw(
    `INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state)
     VALUES ('local_cli', 'fixture', $1::uuid, 'put_page', 'default', $2::uuid, 'notes/a', 'digest', '{}'::jsonb, 1, 1, $3)`,
    [requestId, INCARNATION, state]);
}
async function logPending(params: unknown) {
  await engine.executeRaw(
    `INSERT INTO mcp_request_log (token_name, operation, status, params) VALUES ('fixture', 'put_page', 'accepted_pending', $1::jsonb)`,
    [params === null ? null : JSON.stringify(params)]);
}

describe('queryHealthIndicators pending_writes_later_failed', () => {
  test('valid UUIDs match exactly once; nonmatching/missing/malformed params do not throw or match', async () => {
    const failedId = ID(1);
    const committedId = ID(2);
    await insertRequest(failedId, 'failed');
    await insertRequest(committedId, 'committed');

    await logPending({ write_request_id: failedId });
    await logPending({ write_request_id: failedId }); // duplicate log rows -> DISTINCT r.id = 1
    await logPending({ write_request_id: committedId }); // state not terminal-failed
    await logPending({ write_request_id: ID(3) }); // valid UUID, no matching request row
    await logPending({}); // missing write_request_id
    await logPending({ write_request_id: null });
    await logPending({ write_request_id: '' });
    await logPending({ write_request_id: 'not-a-uuid' });
    await logPending({ write_request_id: '30000000-0000-4000-8000-00000000000g' }); // bad hex
    await logPending({ write_request_id: '30000000-0000-4000-8000-000000000001x' }); // trailing char
    await logPending({ write_request_id: 12345 });
    await logPending(null); // null params

    const health = await queryHealthIndicators(engine);
    expect(health.pending_writes_later_failed).toBe(1);
    expect(Object.keys(health).sort()).toEqual([
      'error_rate', 'expiring_soon', 'oldest_pending_write_age_seconds',
      'pending_writes', 'pending_writes_later_failed',
    ]);
  });

  test('malformed-only log rows yield 0 without throwing', async () => {
    await logPending({ write_request_id: '{not-a-uuid}' });
    await logPending({ write_request_id: '00000000-0000-0000-0000-00000000000' });
    const health = await queryHealthIndicators(engine);
    expect(health.pending_writes_later_failed).toBe(0);
  });

  test('served query guards the uuid cast and plans onto persistence_requests_replay_id', async () => {
    // Enough journal rows that the unindexed column::text form is a seq scan.
    await engine.executeRaw(
      `INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state)
       SELECT 'local_cli', 'fixture', gen_random_uuid(), 'put_page', 'default', $1::uuid, 'notes/a', 'digest', '{}'::jsonb, 1, 1, 'committed'
       FROM generate_series(1, 20000)`, [INCARNATION]);
    await insertRequest(ID(9), 'failed');
    await logPending({ write_request_id: ID(9) });
    await engine.executeRaw('ANALYZE persistence_requests');
    await engine.executeRaw('ANALYZE mcp_request_log');

    const spy = spyOn(engine, 'executeRaw');
    let captured: { sql: string; params: unknown[] } | undefined;
    try {
      const health = await queryHealthIndicators(engine);
      expect(health.pending_writes_later_failed).toBe(1);
      captured = spy.mock.calls
        .map(([sql, params]) => ({ sql: String(sql), params: (params as unknown[]) ?? [] }))
        .find(q => q.sql.includes('FROM mcp_request_log l') && q.sql.includes('JOIN persistence_requests r'));
    } finally { spy.mockRestore(); }
    expect(captured).toBeDefined();
    expect(captured!.sql).not.toContain('r.request_id::text');
    expect(captured!.sql).toContain("l.params->>'write_request_id' ~");
    expect(captured!.sql).toContain('THEN (l.params->>\'write_request_id\')::uuid END');

    const plan = await engine.executeRaw<{ 'QUERY PLAN': string }>(`EXPLAIN ${captured!.sql}`, captured!.params);
    expect(plan.map(row => row['QUERY PLAN']).join('\n')).toContain('persistence_requests_replay_id');
  });
});
