/**
 * The sync tail's read of the pages its runs imported (sync-tail.ts `SYNC_TAIL_IMPORTED_SLUGS_SQL`) looks the receipts up by
 * pass in every plan. As a plain join Postgres could hash every import of the source instead, each with its page text.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { SYNC_TAIL_IMPORTED_SLUGS_SQL } from '../src/core/persistence/sync-tail.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

/** The statement before. */
const BEFORE = `SELECT slug, count(*) OVER ()::int AS total FROM (SELECT e->>'slug' AS slug FROM op_checkpoints m, jsonb_array_elements(m.completed_keys) e
        WHERE m.op='managed-sync-manifest' AND m.fingerprint=ANY($1::text[]) AND e->>'action'='import' AND e->>'slug' IS NOT NULL
        UNION SELECT r.slug FROM persistence_requests r, jsonb_to_recordset($2::text::jsonb) AS p(run_id text, since timestamptz, at timestamptz)
        WHERE r.recovery IS NULL AND NOT r.compacted AND r.state='committed' AND r.completed_at BETWEEN p.since AND p.at AND r.source_id=$3
          AND r.intent ? 'passId' AND r.intent->>'passId'=p.run_id AND r.intent->>'kind'='managed_sync_import') imported GROUP BY slug LIMIT 1000`;

const HOUR = 3_600_000, NOW = Date.now();
const at = (hours: number) => new Date(NOW - hours * HOUR).toISOString();

for (const backend of testBackends()) describe(`the sync tail's imported pages (${backend})`, () => {
  let engine: BrainEngine, close: () => Promise<void>;
  beforeAll(async () => {
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
    const [source] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='default'");
    const rows: unknown[] = [];
    for (const passId of ['pass-a', 'pass-b', 'pass-c', null, undefined]) for (const kind of ['managed_sync_import', 'managed_sync_delete', undefined])
      for (const state of ['committed', 'failed']) for (const recovery of [null, {}]) for (const sourceId of ['default', 'elsewhere']) for (const hours of [1, 5, 30])
        for (const slug of ['shared', 'own']) rows.push({ id: randomUUID(), state, recovery, source_id: sourceId, completed_at: at(hours), compacted: false,
          slug: slug === 'own' ? `n/${rows.length}` : slug, intent: { ...(passId === undefined ? {} : { passId }), ...(kind ? { kind } : {}) } });
    rows.push({ id: randomUUID(), state: 'committed', recovery: null, source_id: 'default', completed_at: at(1), compacted: true, slug: 'compacted', intent: null });
    await engine.executeRaw(`INSERT INTO persistence_requests (id,principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,digest,intent,authority,state,intent_bytes,terminal_reservation,compacted,recovery,completed_at)
      SELECT (e->>'id')::uuid,'application','test',(e->>'id')::uuid,'submit_job',e->>'source_id',$2::uuid,e->>'slug','d',NULLIF(e->'intent','null'::jsonb),'{}'::jsonb,e->>'state',0,0,(e->>'compacted')::boolean,NULLIF(e->'recovery','null'::jsonb),(e->>'completed_at')::timestamptz
      FROM jsonb_array_elements($1::text::jsonb) e`, [JSON.stringify(rows), source!.incarnation]);
    await engine.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES ('managed-sync-manifest','cursor-a',$1::text::jsonb)`,
      [JSON.stringify([{ action: 'import', slug: 'm/one' }, { action: 'import', slug: 'shared' }, { action: 'delete', slug: 'm/gone' }, { action: 'import' }])]);
  }, 120_000);
  afterAll(async () => { await close?.(); }, 60_000);

  const pass = (run_id: string | null, since = at(10), until = at(0)) => ({ run_id, since, at: until });
  test('names the same pages as before for every shape of receipt and owed run', async () => {
    const sizes: number[] = [];
    for (const [runs, passes] of [
      [['pass-a'], [pass('pass-a')]], [['rest', 'pass-a'], [pass('pass-a')]], [['pass-a', 'pass-b'], [pass('pass-a'), pass('pass-b', at(40), at(20))]],
      [['pass-a', 'pass-a'], [pass('pass-a', at(2)), pass('pass-a', at(40), at(20))]], [['cursor-a', 'pass-c'], [pass('pass-c')]], [['cursor-a'], []], [['rest'], []], [[], []],
      [['unknown'], [pass('unknown')]], [['x'], [pass(null)]], [[], [pass('pass-a')]],
    ] as const) for (const source of ['default', 'elsewhere']) {
      const params = [runs, JSON.stringify(passes), source];
      const read = async (sql: string) => (await engine.executeRaw<{ slug: string; total: number }>(sql, params as unknown[])).map(row => `${row.slug} ${row.total}`).sort();
      const before = await read(BEFORE);
      expect(await read(SYNC_TAIL_IMPORTED_SLUGS_SQL)).toEqual(before);
      sizes.push(before.length);
    }
    expect(Math.max(...sizes)).toBeGreaterThan(3);
    expect(Math.min(...sizes)).toBe(0);
  });

  test('looks receipts up by pass even when Postgres hashes the join', async () => {
    const conditions = (sql: string) => engine.transaction(async tx => {
      for (const off of ['nestloop', 'seqscan', 'bitmapscan']) await tx.executeRaw(`SET LOCAL enable_${off}=off`);
      const plan = JSON.stringify(await tx.executeRaw(`EXPLAIN (FORMAT JSON) ${sql}`, [['pass-a'], JSON.stringify([pass('pass-a')]), 'default']));
      return /persistence_requests_pass.*?Index Cond\\*": *\\*"(.*?)\\*",/.exec(plan)?.[1];
    });
    expect(await conditions(BEFORE)).not.toContain('passId');
    expect(await conditions(SYNC_TAIL_IMPORTED_SLUGS_SQL)).toContain('passId');
  });
});
