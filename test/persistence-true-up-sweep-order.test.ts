/**
 * The one-shot sweep of receipts compacted with their full reservation walks the journal in request order.
 *
 * 1. Protects: every compacted receipt is trued up before the sweep records `done`, whatever the number of digits in
 *    its request sequence, and each window ends at the numerically last sequence it read.
 * 2. Fails when: the window is ordered by anything but the bigint sequence. `ORDER BY sequence` under
 *    `SELECT sequence::text AS sequence` sorts the text ('10' < '100' < '2'), the cursor jumps past rows the window never
 *    returned, and those receipts keep their full reservation for good.
 * 3. No new seam: the real sweep over PGLite, and over Postgres when DATABASE_URL is set. No assertion depends on timing
 *    or on the plan.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WriteRequest } from '../src/core/persistence/model.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { RECEIPT_RESERVATION_FLOOR, retainedReceiptBytes } from '../src/core/persistence/receipt-bytes.ts';
import { COMPACTED_SWEEP_KEY, sweepCompactedReservations } from '../src/core/persistence/receipt-true-up.ts';
import { freshBrainFactory, requestFixture } from './helpers/persistence-request-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

/** Ascending as numbers. As text they sort differently, and the last one does not fit in an int4. */
const SEQUENCES = ['2', '3', '9', '10', '11', '19', '20', '21', '99', '100', '101', '999', '1000', '1001', '9999', '10000', '100000', '2147483648'];
const WINDOW = 4;

for (const kind of testBackends()) {
  describe(`compacted-receipt sweep order ${kind}`, () => {
    let factory: Awaited<ReturnType<typeof freshBrainFactory>>;
    let scratch: string;
    beforeAll(async () => {
      scratch = mkdtempSync(join(tmpdir(), 'gbrain-true-up-order-'));
      factory = await freshBrainFactory(kind, process.env.DATABASE_URL);
    }, 120_000);
    afterAll(async () => {
      await factory?.dispose();
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    });

    test('the sweep reads every request once, in sequence order, and trues up each compacted receipt', async () => {
      const engine = await factory.fresh();
      await withEnv({ GBRAIN_HOME: scratch, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        const requests = await requestFixture(engine);
        const ids: string[] = [];
        for (const sequence of SEQUENCES) ids.push((await requests.admit(`receipt-${sequence}`)).id);
        // What an older release left behind: finished, compacted, and still charged the full admission reservation.
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw('UPDATE persistence_requests r SET sequence = r.sequence + 1000000000000');
          await tx.executeRaw(`UPDATE persistence_requests r SET sequence = t.sequence, state = 'committed', outcome = '{}'::jsonb,
              completed_at = now(), intent = NULL, compacted = true, terminal_reservation = $3
            FROM unnest($1::uuid[], $2::bigint[]) AS t(id, sequence) WHERE r.id = t.id`, [ids, SEQUENCES, RECEIPT_RESERVATION_FLOOR]);
          await tx.executeRaw(`UPDATE persistence_counters SET outstanding_count = 0, intent_bytes = 0, terminal_bytes = $1
            WHERE key = 'brain' OR key LIKE 'principal:%'`, [SEQUENCES.length * RECEIPT_RESERVATION_FLOOR]);
        });

        const cursors: string[] = [];
        for (let pass = 0; pass <= SEQUENCES.length; pass++) {
          const { done } = await sweepCompactedReservations(engine, WINDOW);
          cursors.push((await engine.getConfig(COMPACTED_SWEEP_KEY))!);
          if (done) break;
        }

        const rows = await engine.executeRaw<WriteRequest>('SELECT * FROM persistence_requests r ORDER BY r.sequence');
        expect(rows.map(row => String(row.sequence))).toEqual(SEQUENCES);
        const stillFull = rows.filter(row => Number(row.terminal_reservation) !== retainedReceiptBytes(row, { stage: 'compacted' }));
        expect(stillFull.map(row => String(row.sequence))).toEqual([]);
        expect(cursors).toEqual(['10', '21', '999', '10000', '2147483648', 'done']);
        const kept = rows.reduce((sum, row) => sum + Number(row.terminal_reservation), 0);
        const counters = await engine.executeRaw<{ terminal_bytes: string }>(
          "SELECT terminal_bytes::text FROM persistence_counters WHERE key = 'brain' OR key LIKE 'principal:%'");
        expect(counters.length).toBeGreaterThan(0);
        for (const counter of counters) expect(Number(counter.terminal_bytes)).toBe(kept);
      });
    }, 120_000);

    // What an upgraded brain holds under the text-ordered sweep's key: 'done', or its cursor partway. Over 1..5000 that
    // sweep's first window ended at 1899 without reading 2..9, 20..99 or 200..999.
    for (const recorded of ['done', '1899']) {
      test(`a brain whose text-ordered sweep recorded ${recorded} is walked again from the start, once`, async () => {
        const engine = await factory.fresh();
        const receipts = 5000;
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation,
              slug, digest, authority, intent_bytes, terminal_reservation, sequence, state, outcome, compacted, completed_at)
            SELECT 'application', 'sweep-probe', gen_random_uuid(), 'put_page', s.id, s.incarnation, 'receipt-' || g, md5(g::text), '{}'::jsonb, 0, $1,
              g, 'committed', '{}'::jsonb, true, now()
            FROM generate_series(1, ${receipts}) g CROSS JOIN sources s WHERE s.id = 'default'`, [RECEIPT_RESERVATION_FLOOR]);
          await tx.executeRaw(`INSERT INTO persistence_counters (key, terminal_bytes)
            SELECT k, $1 FROM unnest(ARRAY['brain', 'principal:application:sweep-probe']) k
            ON CONFLICT (key) DO UPDATE SET terminal_bytes = excluded.terminal_bytes`, [receipts * RECEIPT_RESERVATION_FLOOR]);
        });
        await engine.setConfig('persistence.true_up.compacted_through', recorded);

        for (let pass = 0; pass < 10; pass++) if ((await sweepCompactedReservations(engine)).done) break;

        const [full] = await engine.executeRaw<{ n: number; first: string | null; last: string | null }>(
          `SELECT count(*)::int AS n, min(r.sequence)::text AS first, max(r.sequence)::text AS last
             FROM persistence_requests r WHERE r.terminal_reservation = $1`, [RECEIPT_RESERVATION_FLOOR]);
        expect(full).toEqual({ n: 0, first: null, last: null });
        const kept = retainedReceiptBytes({ authority: {}, outcome: {} }, { stage: 'compacted' });
        const counters = await engine.executeRaw<{ terminal_bytes: string }>(
          "SELECT terminal_bytes::text FROM persistence_counters WHERE key IN ('brain', 'principal:application:sweep-probe')");
        expect(counters.map(counter => Number(counter.terminal_bytes))).toEqual([receipts * kept, receipts * kept]);
        expect(await engine.getConfig(COMPACTED_SWEEP_KEY)).toBe('done');
        expect(await sweepCompactedReservations(engine)).toEqual({ freed_bytes: 0, done: true });
      }, 120_000);
    }
  });
}
