/**
 * The exact master SQL text and bind vector of the per-source held-file read (src/core/persistence/held-reads.ts
 * `readHeldCoverage`). The text below was copied out of that function at origin/master 3e081cd243, where it ran
 * through `engine.executeRaw`, never produced from the helpers. The read runs on a real PGLite engine; every
 * op_checkpoints statement it sends is recorded, whichever member sends it.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { readHeldCoverage } from '../src/core/persistence/held-reads.ts';
import { ALL_SOURCES } from '../src/core/source-id.ts';

const MASTER = `SELECT s.id AS source_id,
        COALESCE((h.completed_keys->0->>'count')::int,0) AS count, COALESCE((h.completed_keys->0->>'stale')::int,0) AS stale,
        COALESCE((h.completed_keys->0->>'fences')::int,0) AS fences, COALESCE((h.completed_keys->0->>'concurrent')::int,0) AS concurrent,
        COALESCE((h.completed_keys->0->>'stalled')::int,0) AS stalled, COALESCE((h.completed_keys->0->>'dirty')::int,0) AS dirty,
        COALESCE((h.completed_keys->0->>'drift')::int,0) AS drift
      FROM op_checkpoints h JOIN sources s ON h.fingerprint=s.id||':'||s.incarnation::text
      WHERE h.op=$1 AND s.archived IS NOT TRUE AND ($2::text[] IS NULL OR s.id=ANY($2::text[]))
        AND COALESCE((h.completed_keys->0->>'count')::int,0)>0
      ORDER BY s.id`;

let engine: PGLiteEngine;
const calls: Array<{ text: string; params: unknown[] }> = [];
let recorded: BrainEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();
  recorded = new Proxy(engine, {
    get(target, prop) {
      if (prop === 'executeRaw') return (text: string, params: unknown[] = []) => {
        if (text.includes('op_checkpoints')) calls.push({ text, params });
        return target.executeRaw(text, params);
      };
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(recorded) : value;
    },
  }) as unknown as BrainEngine;
}, 120_000);

afterAll(async () => { await engine?.disconnect(); });

test('readHeldCoverage keeps its master statement and bind vector for each scope', async () => {
  calls.length = 0;
  await readHeldCoverage(recorded, {});
  await readHeldCoverage(recorded, { sourceId: ALL_SOURCES });
  await readHeldCoverage(recorded, { sourceId: 'default' });
  await readHeldCoverage(recorded, { sourceIds: ['b', 'a'] });
  expect(await readHeldCoverage(recorded, { sourceIds: [] })).toEqual([]);
  const op = 'sync-hold-summary';
  expect(calls).toEqual([
    { text: MASTER, params: [op, null] },
    { text: MASTER, params: [op, null] },
    { text: MASTER, params: [op, ['default']] },
    { text: MASTER, params: [op, ['b', 'a']] },
  ]);
});
