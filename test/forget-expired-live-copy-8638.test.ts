/**
 * #8638: forget / forget_fact on an already-expired fact when a live copy of the
 * same claim exists, and stability of facts.context on repeated retries.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

for (const backend of testBackends()) describe(`forget expired live-copy & retry stability (${backend}, #8638)`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
  }, 180_000);

  afterAll(async () => { await disposePersistenceConsumer(engine); await close?.(); }, 180_000);

  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM fact_withdrawals');
    await engine.executeRaw('DELETE FROM facts');
  });

  async function seedExpiredAndLive(claim: string, entity = 'people/alice-example') {
    const oldRow = await engine.insertFact({ fact: claim, kind: 'fact', entity_slug: entity, source: 'test', visibility: 'world', context: 'initial' }, { source_id: 'default' });
    await engine.expireFact(oldRow.id);
    const liveRow = await engine.insertFact({ fact: claim, kind: 'fact', entity_slug: entity, source: 'test', visibility: 'world', context: 're-added' }, { source_id: 'default' });
    return { oldId: oldRow.id, liveId: liveRow.id };
  }

  test('forget_fact on an expired target withdraws live same-claim copy and reports committed success (not fact_already_expired)', async () => {
    const { oldId, liveId } = await seedExpiredAndLive('Alice Example moved to Lisbon');
    const res = await dispatchToolCall(engine, 'forget_fact', { id: oldId, reason: 'stale city' }, { remote: true, sourceId: 'default' });
    const body = JSON.parse(res.content[0]!.text!);
    expect(res.isError, JSON.stringify(body)).not.toBe(true);
    expect(body.expired).toBe(true);
    const rows = await engine.executeRaw<{ id: number; expired: boolean; context: string | null }>(
      'SELECT id, expired_at IS NOT NULL AS expired, context FROM facts WHERE id = ANY($1::int[]) ORDER BY id',
      [[oldId, liveId]],
    );
    expect(rows.find(r => Number(r.id) === oldId)?.context).toBe('initial');
    const live = rows.find(r => Number(r.id) === liveId);
    expect(live?.expired).toBe(true);
    expect(live?.context).toContain('forgotten: stale city');
  }, 60_000);

  test('forget verb on an expired target with a live copy returns expired: true (matches forget_fact)', async () => {
    const { oldId, liveId } = await seedExpiredAndLive('Alice Example joined Acme Example');
    const res = await dispatchToolCall(engine, 'forget', { id: String(oldId), reason: 'wrong employer' }, { remote: true, sourceId: 'default' });
    const body = JSON.parse(res.content[0]!.text!);
    expect(res.isError, JSON.stringify(body)).not.toBe(true);
    expect(body.expired).toBe(true);
    const [live] = await engine.executeRaw<{ expired: boolean; context: string | null }>(
      'SELECT expired_at IS NOT NULL AS expired, context FROM facts WHERE id = $1', [liveId],
    );
    expect(live?.expired).toBe(true);
    expect(live?.context).toContain('forgotten: wrong employer');
  }, 60_000);

  test('repeated forget_fact and forget with reason on an expired-only target do not grow facts.context', async () => {
    const row = await engine.insertFact({ fact: 'Alice Example speaks Portuguese', kind: 'fact', entity_slug: 'people/alice-example', source: 'test', visibility: 'world', context: 'origin' }, { source_id: 'default' });
    await engine.expireFact(row.id);

    const r1 = await dispatchToolCall(engine, 'forget_fact', { id: row.id, reason: 'retry one' }, { remote: true, sourceId: 'default' });
    expect(r1.isError).toBe(true);
    expect(JSON.parse(r1.content[0]!.text!).error).toBe('fact_already_expired');

    const r2 = await dispatchToolCall(engine, 'forget_fact', { id: row.id, reason: 'retry two' }, { remote: true, sourceId: 'default' });
    expect(r2.isError).toBe(true);
    expect(JSON.parse(r2.content[0]!.text!).error).toBe('fact_already_expired');

    const r3 = await dispatchToolCall(engine, 'forget', { id: String(row.id), reason: 'retry three' }, { remote: false, sourceId: 'default' });
    const b3 = JSON.parse(r3.content[0]!.text!);
    expect(r3.isError, JSON.stringify(b3)).not.toBe(true);
    expect(b3.expired).toBe(false);

    const [after] = await engine.executeRaw<{ context: string | null }>('SELECT context FROM facts WHERE id = $1', [row.id]);
    expect(after?.context).toBe('origin');
    const ledger = await engine.executeRaw("SELECT 1 FROM fact_withdrawals WHERE source_id='default' AND fact_hash=gbrain_fact_fingerprint($1)", ['Alice Example speaks Portuguese']);
    expect(ledger).toHaveLength(1);
  }, 60_000);
});
