/**
 * A date-only string bound to a timestamptz parameter is midnight UTC on both engines, whatever the session TimeZone.
 *
 * postgres.js turns the string into a Date before sending it, and JavaScript reads '2026-06-01' as midnight UTC; gbrain's
 * own date math (isBackdatedObservation in mergeOntologyFact, finalizeLastSeen, findAnomalies) reads it the same way.
 * PGLite sent the string as is and the server read it as midnight in the session zone, which on PGLite is the computer's
 * UTC offset. In Los Angeles every date-only valid_from of an ontology observation was stored 7 or 8 hours late, a
 * second source reporting the same value for the same day was stored as a new open observation instead of a
 * corroboration, and once the value changed, findOntologyConflicts reported a conflict Postgres does not. In Tokyo
 * takes_resolve, which stamps resolved_at with the request's UTC date, stored every resolution on the day before.
 *
 * 1. Protects: '2026-06-01' bound to $1::timestamptz is 2026-06-01T00:00:00.000Z in a UTC, a Los Angeles and a Tokyo
 *    session, and an instant with an offset is unchanged; in a Los Angeles session mergeOntologyFact stores valid_from
 *    at midnight UTC, corroborates a second source for the same day, and after a new value leaves no conflict; in a
 *    Tokyo session takes_resolve stores resolved_at at midnight UTC of the request's day.
 * 2. Fails when: PGLite binds a date-only timestamptz string in the session zone again.
 * 3. PGLite and Postgres via testBackends() (the takes_resolve case on PGLite only); one pooled connection, so a session
 *    set_config reaches every statement.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const ALICE = 'people/alice-example';
const ZONES = ['UTC', 'America/Los_Angeles', 'Asia/Tokyo'] as const;

async function inZone<T>(engine: BrainEngine, zone: string, fn: () => Promise<T>): Promise<T> {
  await engine.executeRaw(`SELECT set_config('TimeZone', $1, false)`, [zone]);
  try {
    const out = await fn();
    const [{ tz }] = await engine.executeRaw<{ tz: string }>(`SELECT current_setting('TimeZone') AS tz`);
    expect(tz).toBe(zone); // the statements ran on the session the zone was set on
    return out;
  } finally {
    await engine.executeRaw(`SELECT set_config('TimeZone', 'UTC', false)`);
  }
}

const iso = (v: unknown) => (v === null || v === undefined ? null : new Date(v as string).toISOString());

for (const backend of testBackends()) describe(`[${backend}] a date-only timestamptz parameter is midnight UTC`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 1));
    else { const pg = new PGLiteEngine(); await pg.connect({ engine: 'pglite' } as never); await pg.initSchema(); engine = pg; close = () => pg.disconnect(); }
    await importFromContent(engine, ALICE, '---\ntype: person\ntitle: Alice Example\n---\nAlice Example is a person.\n', { noEmbed: true });
  }, 180_000);

  afterAll(async () => {
    if (engine) await disposePersistenceConsumer(engine);
    await close?.();
  }, 120_000);

  test('in a UTC, Los Angeles or Tokyo session the same instants come back', async () => {
    const out: Record<string, { day: string | null; zoned: string | null }> = {};
    for (const zone of ZONES) {
      out[zone] = await inZone(engine, zone, async () => {
        const [row] = await engine.executeRaw<{ day: unknown; zoned: unknown }>(
          'SELECT $1::timestamptz AS day, $2::timestamptz AS zoned', ['2026-06-01', '2026-06-01T10:00:00+09:00']);
        return { day: iso(row.day), zoned: iso(row.zoned) };
      });
    }
    for (const zone of ZONES) expect({ zone, ...out[zone] }).toEqual({ zone, day: '2026-06-01T00:00:00.000Z', zoned: '2026-06-01T01:00:00.000Z' });
  });

  test('in a Los Angeles session, ontology observations keep their day and corroborate', async () => {
    const out = await inZone(engine, 'America/Los_Angeles', async () => {
      const observe = (value: string, source: string, validFrom: string) =>
        engine.mergeOntologyFact({ entitySlug: ALICE, dimension: 'employer', value, source, validFrom, confidence: 0.9 });
      const first = await observe('companies/acme-example', 'notes/a-example', '2026-06-01');
      const second = await observe('companies/acme-example', 'notes/b-example', '2026-06-01');
      const change = await observe('companies/widget-example', 'notes/c-example', '2026-09-01');
      const view = (rows: Awaited<ReturnType<BrainEngine['getOntology']>>) => rows.map(r => ({ value: r.value, valid_from: iso(r.valid_from), valid_to: iso(r.valid_to) }));
      return {
        actions: [first.action, second.action, change.action],
        before: view(await engine.getOntology(ALICE, { asof: '2026-08-31' })),
        after: view(await engine.getOntology(ALICE, { asof: '2026-09-01' })),
        conflicts: await engine.findOntologyConflicts(),
      };
    });
    expect(out).toEqual({
      actions: ['inserted', 'corroborated', 'superseded_prior'],
      before: [{ value: 'companies/acme-example', valid_from: '2026-06-01T00:00:00.000Z', valid_to: '2026-09-01T00:00:00.000Z' }],
      after: [{ value: 'companies/widget-example', valid_from: '2026-09-01T00:00:00.000Z', valid_to: null }],
      conflicts: [],
    });
  });

  // PGLite only: on Postgres postgres.js already sends the request day as midnight UTC (first test), and its persistence
  // writer needs a second pooled connection, which this one-connection engine (kept so the session zone reaches every
  // statement) does not have.
  if (backend === 'pglite') test('in a Tokyo session, takes_resolve stores resolved_at at midnight UTC of the request day', async () => {
    const stdio = await registerLocalWriter(engine, 'stdio');
    const call = (op: string, params: Record<string, unknown>) => withVerifiedLocalRegistration(engine, stdio, () =>
      dispatchToolCall(engine, op, { request_id: randomUUID(), ...params }, {
        config: { engine: backend, embedding_disabled: true }, remote: true, transport: 'stdio', sourceId: 'default', takesHoldersAllowList: ['world'],
      }));
    const out = await inZone(engine, 'Asia/Tokyo', async () => {
      const days = [new Date().toISOString().slice(0, 10)];
      const added = await call('takes_add', { slug: ALICE, claim: 'Alice Example ships weekly.', kind: 'take', holder: 'world', weight: 0.7 });
      const resolved = await call('takes_resolve', { slug: ALICE, row_num: 1, quality: 'correct', evidence: 'shipped' });
      days.push(new Date().toISOString().slice(0, 10)); // the request's UTC day, read on both sides of the call
      const [row] = await engine.executeRaw<{ resolved_at: unknown }>(
        'SELECT t.resolved_at FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.slug = $1 AND t.row_num = 1', [ALICE]);
      return { errors: [added.isError ?? false, resolved.isError ?? false], resolvedAt: iso(row?.resolved_at), days };
    });
    expect(out.errors).toEqual([false, false]);
    expect(out.days.map((day): string | null => `${day}T00:00:00.000Z`)).toContain(out.resolvedAt);
  });
});
