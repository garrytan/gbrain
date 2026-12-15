/**
 * doctor's adopted skill-pack read (src/core/shared-skills/adopted-packs.ts adoptedSkillPackSourceIds, used by
 * doctor source_routing_health and sync_freshness) reaches sources, shared_skill_packs and shared_skill_heads through
 * the typed member listAdoptedSkillPackSourceIds (engine-sql/doctor-sources.ts). On PGLite and Postgres that member
 * sends the statement the helper sent through `executeRaw` before it was routed through the member, with no binds. A
 * drift here changes a query plan or a result on one engine alone, which parity cannot see.
 *
 * Protects: the statement equals the old raw statement byte for byte, with no binds, on both SQL engines, and a
 * schema without the shared-skills tables still reads as no adopted packs. Fails when the member reorders a clause,
 * changes whitespace, adds a bind or an ORDER BY, or the helper stops swallowing the missing-table error. Postgres
 * runs on the recording fake (no database); PGLite runs a real engine with its handle's `query` recorded.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { adoptedSkillPackSourceIds } from '../src/core/shared-skills/adopted-packs.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';

// The statement adopted-packs.ts sent through executeRaw before this read became the typed member.
const OLD = `SELECT s.id FROM sources s
        WHERE s.id <> 'default' AND EXISTS (
          SELECT 1 FROM shared_skill_packs p
            JOIN shared_skill_heads h ON h.source_id = p.source_id AND h.source_incarnation = p.source_incarnation
                                     AND h.pack_id = p.pack_id AND NOT h.deleted
           WHERE p.source_id = s.id AND p.source_incarnation = s.incarnation)`;

let pglite: PGLiteEngine;
beforeAll(async () => {
  pglite = new PGLiteEngine();
  await pglite.connect({});
  await pglite.initSchema();
}, 120_000);
afterAll(async () => { await pglite.disconnect(); });

test('Postgres: the adopted skill-pack read sends the old statement with no binds', async () => {
  const fake = makeFakeSql(() => [{ id: 'pack-source' }]);
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  expect([...await adoptedSkillPackSourceIds(engine)]).toEqual(['pack-source']);
  expect(fake.statements().filter(s => s.text.includes('shared_skill_packs')).map(s => ({ text: s.text, params: s.params }))).toEqual([{ text: OLD, params: [] }]);
});

test('PGLite: the adopted skill-pack read sends the old statement with no binds', async () => {
  const recorded: Array<{ text: string; params: unknown[] }> = [];
  const db = (pglite as unknown as { db: Record<string, unknown> & { query: (text: string, params?: unknown[]) => Promise<unknown> } }).db;
  const query = db.query;
  db.query = (text: string, params?: unknown[]) => {
    if (text.includes('shared_skill_packs')) recorded.push({ text, params: params ?? [] });
    return query.call(db, text, params);
  };
  let ids: string[];
  try { ids = [...await adoptedSkillPackSourceIds(pglite)]; } finally { db.query = query; }
  expect(ids).toEqual([]);
  expect(recorded).toEqual([{ text: OLD, params: [] }]);
}, 60_000);

test('a schema without the shared-skills tables reads as no adopted packs', async () => {
  const missing = Object.assign(new Error('relation "shared_skill_packs" does not exist'), { code: '42P01' });
  const engine = { listAdoptedSkillPackSourceIds: async () => { throw missing; } } as unknown as PGLiteEngine;
  expect([...await adoptedSkillPackSourceIds(engine)]).toEqual([]);
  const other = { listAdoptedSkillPackSourceIds: async () => { throw new Error('connection reset'); } } as unknown as PGLiteEngine;
  await expect(adoptedSkillPackSourceIds(other)).rejects.toThrow('connection reset');
});
