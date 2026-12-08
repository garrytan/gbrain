/**
 * BrainEngine parity — two first claims of a source's sync pass row race: exactly one lands.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: with no pass row stored, two concurrent `writeSyncPassRow` calls carrying different lease tokens and no
 *    enclosing transaction land exactly one row; the loser answers false and the stored row carries the winner's lease.
 *    PostgreSQL and PGLite get this from `INSERT ... ON CONFLICT DO UPDATE ... WHERE lease_token = $5`
 *    (engine-sql/sync-hold-store.ts), which re-checks the lease against the row that won the insert.
 *  - Regression: the Rust member read the missing row, then wrote unconditionally (`putOpCheckpointRow`), so both
 *    calls saw no row, both wrote, the second overwrote the first's lease, and both answered true.
 *  - Why existing coverage misses it: every pass-row case writes one call at a time.
 *  - Seam: none. The real member on every arm.
 */
import { describe, expect } from 'bun:test';
import { readPassRow, writePassRow } from '../../src/core/persistence/sync-pass-row.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

describe('sync pass row first lease', () => {
  parityTest('two concurrent first claims with different leases land exactly one row, under the winner\'s lease',
    { methods: ['writeSyncPassRow', 'readSyncPassRow'] },
    async (engine) => {
      // The pass row is an op checkpoint keyed by source and incarnation; neither member reads the source row.
      const inc = '1';
      const pass = (lease: string) =>
        ({ source_id: 'repo', incarnation: inc, lease_token: lease, step: 0, telemetry: { outcome: 'open', started_at: '2000-01-01T00:00:00.000Z' } }) as never;

      const [a, b] = await Promise.all([writePassRow(engine, pass('lease-a')), writePassRow(engine, pass('lease-b'))]);
      const stored = (await readPassRow(engine, 'repo', inc))?.value as { lease_token?: string } | undefined;
      const winner = a ? 'lease-a' : b ? 'lease-b' : null;

      const result = { landed: [a, b].filter(Boolean).length, storedIsWinner: stored?.lease_token === winner };
      expect(result).toEqual({ landed: 1, storedIsWinner: true });
      return result;
    });
});
