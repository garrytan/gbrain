/**
 * #11043: the compaction listing ordered by `sequence`, so the planner walked the whole table in sequence order to find a
 * few eligible receipts. It orders by `completed_at` (the partial `persistence_requests_compactable` index's column).
 *
 * Protects (red before: the listing returns the earlier-admitted, later-completed receipt first): oldest completed first.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listCompactableReceipts } from '../src/core/engine-sql/persistence-housekeeping.ts';
import type { LegacyUnscopedRead } from '../src/core/engine-sql/brands.ts';
import { editRequest, freshBrainFactory, requestFixture } from './helpers/persistence-request-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

for (const kind of testBackends()) describe(`[${kind}] #11043: compaction listing order`, () => {
  let factory: Awaited<ReturnType<typeof freshBrainFactory>>;
  let scratch: string;
  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), 'gbrain-11043-'));
    factory = await freshBrainFactory(kind, process.env.DATABASE_URL);
  }, 120_000);
  afterAll(async () => { await factory?.dispose(); if (scratch) rmSync(scratch, { recursive: true, force: true }); });

  test('lists the earliest completed receipt first, whatever its sequence', () => withEnv({ GBRAIN_HOME: scratch, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
    const engine = await factory.fresh();
    const requests = await requestFixture(engine);
    const first = await requests.admit('first');
    const second = await requests.admit('second');
    // The earlier-admitted receipt completed later.
    await editRequest(engine, first.id, `state='committed',completed_at=now()-interval '100 days',published_at=now(),claim_expires_at=NULL`);
    await editRequest(engine, second.id, `state='committed',completed_at=now()-interval '200 days',published_at=now(),claim_expires_at=NULL`);
    await engine.executeRaw('DELETE FROM persistence_effects WHERE request_id IN ($1::uuid,$2::uuid)', [first.id, second.id]);
    const rows = await listCompactableReceipts<{ id: string }>(engine as unknown as LegacyUnscopedRead, 30);
    expect(rows.map(r => r.id)).toEqual([second.id, first.id]);
  }), 180_000);
});
