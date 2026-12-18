/**
 * #11992: `expireFactAtDate` ends a fact on a day, and the engine contract (test/engine-parity/fact-expiry-direct.test.ts)
 * is UTC midnight of that day, as Postgres and the Rust store store it. PGLite bound the bare day to `timestamptz` in
 * the session TimeZone, which a cold PGLite open takes from the host: east of UTC the stored instant fell on the
 * previous UTC day (2026-01-14T15:00Z at +09), west of it later in the day. The day is now cast to UTC midnight in SQL.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

let engine: PGLiteEngine;
const entity = 'notes/fixture-entity';

beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
afterAll(async () => { await engine.disconnect(); });

for (const zone of ['Asia/Tokyo', 'America/New_York', 'UTC']) {
  test(`a fact expired on 2026-01-15 under session zone ${zone} ends at 2026-01-15T00:00Z and keeps its first expiry`, async () => {
    await engine.executeRaw(`SELECT set_config('TimeZone', $1, false)`, [zone]);
    try {
      const { id } = await engine.insertFact({ fact: `Fixture claim ${zone}`, source: 'fixture', entity_slug: entity }, { source_id: 'default' });
      await engine.expireFactAtDate(id, '2026-01-15');
      await engine.expireFactAtDate(id, '2026-01-16');
      const rows = await engine.listFactsByEntity('default', entity, { activeOnly: false });
      const row = rows.find(r => r.id === id)!;
      // On master at +09 this was 2026-01-14T15:00:00.000Z, at -05 2026-01-15T05:00:00.000Z.
      expect(row.valid_until!.toISOString()).toBe('2026-01-15T00:00:00.000Z');
      expect(row.expired_at).toBeInstanceOf(Date);
    } finally {
      await engine.executeRaw(`SELECT set_config('TimeZone', 'UTC', false)`);
    }
  });
}
