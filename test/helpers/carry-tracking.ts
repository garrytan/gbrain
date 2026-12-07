/**
 * Test helpers for the managed carry's change tracking (src/core/engine-sql/managed-carry-tracking.ts).
 *
 * `assertNoCarryTracking(engine)` is what a swap test calls on a brain that must never have been tracked (a brain that
 * is not managed, a fresh `gbrain init --rust` brain, a brain after a finished or abandoned run): it fails naming
 * every tracking schema, relation, function and trigger it finds. `carryCatalogSnapshot(engine)` is the catalog the
 * drop must restore byte for byte.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { carryTrackingResidue } from '../../src/core/engine-sql/managed-carry-tracking.ts';

export async function assertNoCarryTracking(engine: Pick<BrainEngine, 'executeRaw'>): Promise<void> {
  expect(await carryTrackingResidue(engine)).toEqual([]);
}

/** Every user schema, relation (with its kind), trigger (with its state), function (with its body hash) and schema-version row, sorted. */
export async function carryCatalogSnapshot(engine: Pick<BrainEngine, 'executeRaw'>): Promise<string[]> {
  const rows = await engine.executeRaw<{ what: string }>(
    `SELECT 'schema ' || nspname AS what FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema'
     UNION ALL SELECT 'relation ' || n.nspname || '.' || c.relname || ' ' || c.relkind::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
     UNION ALL SELECT 'trigger ' || c.relname || '.' || t.tgname || ' ' || t.tgenabled::text || ' ' || t.tgtype::text FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
       WHERE NOT t.tgisinternal
     UNION ALL SELECT 'function ' || n.nspname || '.' || p.proname || ' ' || md5(p.prosrc) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema' AND p.prolang = (SELECT oid FROM pg_language WHERE lanname = 'plpgsql')
     UNION ALL SELECT 'version ' || value FROM config WHERE key = 'version'
     ORDER BY 1`);
  return rows.map(r => r.what);
}
