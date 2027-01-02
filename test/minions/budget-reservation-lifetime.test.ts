import { afterAll, beforeAll, expect, test } from 'bun:test';
import { reserve, reserveGroup } from '../../src/core/minions/budget-meter.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => { await engine.disconnect(); });

test('client and group holds get their full TTL after waiting for the database connection', async () => {
  const occupied = Promise.withResolvers<void>();
  const queued = Promise.withResolvers<void>();
  const blocker = engine.transaction(async () => {
    occupied.resolve();
    await queued.promise;
    await Bun.sleep(25);
  });
  await occupied.promise;
  const opts = { estimatedCents: 10, capCents: 10, model: 'test-model', provider: 'test-provider' };
  const client = reserve(engine, { ...opts, clientId: 'test-client' });
  const group = reserveGroup(engine, { ...opts, budgetKey: 'group:test-budget' });
  queued.resolve();
  const [, clientHold, groupHold] = await Promise.all([blocker, client, group]);

  const rows = await engine.executeRaw<{ ttl_ms: number }>(
    `SELECT (EXTRACT(EPOCH FROM (expires_at - created_at)) * 1000)::float8 AS ttl_ms
       FROM mcp_spend_reservations WHERE reservation_id IN ($1, $2)
       ORDER BY client_id NULLS LAST`,
    [clientHold.reservationId, groupHold.reservationId],
  );
  expect(rows.map(row => row.ttl_ms)).toEqual([clientHold.ttlMs, groupHold.ttlMs]);
});

test('time already spent in a transaction does not shorten either hold', async () => {
  await engine.transaction(async tx => {
    await Bun.sleep(25);
    const [{ earliest }] = await tx.executeRaw<{ earliest: string }>('SELECT clock_timestamp()::text AS earliest');
    const opts = { estimatedCents: 10, capCents: 10, model: 'test-model', provider: 'test-provider' };
    const client = await reserve(tx, { ...opts, clientId: 'waiting-client' });
    const group = await reserveGroup(tx, { ...opts, budgetKey: 'group:waiting-budget' });

    for (const hold of [client, group]) {
      const rows = await tx.executeRaw<{ full_ttl: boolean }>(
        `SELECT expires_at >= $2::timestamptz + $3::double precision * interval '1 millisecond' AS full_ttl
           FROM mcp_spend_reservations WHERE reservation_id = $1`,
        [hold.reservationId, earliest, hold.ttlMs],
      );
      expect(rows).toEqual([{ full_ttl: true }]);
    }
  });
});
