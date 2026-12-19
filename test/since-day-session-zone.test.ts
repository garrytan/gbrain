/**
 * A `since: YYYY-MM-DD` day starts at its UTC midnight, whatever the session TimeZone.
 *
 * gbrain's days are UTC (search turns a bare `since` into its UTC midnight in resolveSearchDateBounds because "a bare
 * date is cast in the database session's timezone"). Two reads still let SQL turn the day into an instant, and SQL
 * follows the session TimeZone: a PGLite brain takes the computer's UTC offset when it opens and a Postgres brain the
 * server's `timezone` setting.
 * - get_stats `since` reached countPagesBy as the bare date, cast with `::text::timestamptz`.
 * - chronicle_backfill `since` compared pages' updated_at with `$n::date`.
 *
 * 1. Protects: in sessions at UTC+14 (Pacific/Kiritimati) and UTC-11 (Pacific/Pago_Pago) both reads give the UTC
 *    session's answer: the page updated three hours after that UTC midnight counts, the one two hours before does not.
 * 2. Fails when: either bound follows the session TimeZone again.
 * 3. PGLite and Postgres via testBackends(); one pooled connection, so a session set_config reaches every read.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const SINCE = '2026-06-01';
// One page three hours after that UTC midnight, one two hours before it: a stat-probe page counted by its
// effective_date and a meeting page scanned by the backfill by its updated_at.
const AFTER = '2026-06-01T03:00:00Z';
const BEFORE = '2026-05-31T22:00:00Z';
const ZONES = ['UTC', 'Pacific/Kiritimati', 'Pacific/Pago_Pago'] as const;

async function inZone<T>(engine: BrainEngine, zone: string, fn: () => Promise<T>): Promise<T> {
  await engine.executeRaw(`SELECT set_config('TimeZone', $1, false)`, [zone]);
  try {
    const out = await fn();
    const [{ tz }] = await engine.executeRaw<{ tz: string }>(`SELECT current_setting('TimeZone') AS tz`);
    expect(tz).toBe(zone); // the read ran on the session the zone was set on
    return out;
  } finally {
    await engine.executeRaw(`SELECT set_config('TimeZone', 'UTC', false)`);
  }
}

function callOp(engine: BrainEngine, name: string, params: Record<string, unknown>): Promise<unknown> {
  const ctx = {
    engine, config: {}, logger: console, dryRun: false, remote: false, sourceId: 'default',
    emitResponseMeta: () => {}, emitNotice: () => {},
  } as unknown as OperationContext;
  return operations.find(o => o.name === name)!.handler(ctx, params);
}

for (const backend of testBackends()) describe(`[${backend}] a since day starts at its UTC midnight in any session zone`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 1));
    else { const pg = new PGLiteEngine(); await pg.connect({ engine: 'pglite' } as never); await pg.initSchema(); engine = pg; close = () => pg.disconnect(); }
    const page = (slug: string, type: string, at: string, effective: string | null) => engine.executeRaw(
      `INSERT INTO pages (source_id, slug, type, title, created_at, updated_at, effective_date)
       VALUES ('default', $1, $2, $1, $3::timestamptz, $3::timestamptz, $4::timestamptz)`, [slug, type, at, effective]);
    await page('probes/after-midnight-example', 'stat-probe', AFTER, AFTER);
    await page('probes/before-midnight-example', 'stat-probe', BEFORE, BEFORE);
    await page('meetings/after-midnight-example', 'meeting', AFTER, null);
    await page('meetings/before-midnight-example', 'meeting', BEFORE, null);
  }, 180_000);

  afterAll(async () => { await close?.(); }, 120_000);

  test('get_stats since YYYY-MM-DD counts from that UTC midnight and echoes the date', async () => {
    const out: Record<string, { since: string; probes: number }> = {};
    for (const zone of ZONES) {
      out[zone] = await inZone(engine, zone, async () => {
        const stats = await callOp(engine, 'get_stats', { by: 'type', since: SINCE }) as { since: string; groups: Array<{ type: string; pages: number }> };
        return { since: stats.since, probes: stats.groups.find(g => g.type === 'stat-probe')?.pages ?? 0 };
      });
    }
    for (const zone of ZONES) expect({ zone, ...out[zone] }).toEqual({ zone, since: SINCE, probes: 1 });
  });

  test('chronicle_backfill since YYYY-MM-DD scans the pages updated from that UTC midnight', async () => {
    const out: Record<string, unknown> = {};
    for (const zone of ZONES) {
      out[zone] = await inZone(engine, zone, async () =>
        ((await callOp(engine, 'chronicle_backfill', { since: SINCE, dry_run: true })) as { scanned: number }).scanned);
    }
    for (const zone of ZONES) expect({ zone, scanned: out[zone] }).toEqual({ zone, scanned: 1 });
  });
});
