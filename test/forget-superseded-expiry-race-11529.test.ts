import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { forgetFactInFence } from '../src/core/facts/forget.ts';

let db: PGLiteEngine;
beforeAll(async () => {
  db = new PGLiteEngine();
  await db.connect({});
  await db.initSchema();
  await db.setConfig('sync.write_through', 'false');
});
afterAll(async () => { await db.disconnect(); });

test('a supersession losing the expiry update cannot mirror another end date', async () => {
  const slug = 'notes/evergreen', sourceId = 'default';
  const compiled_truth = `<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | Pine grew. | fact | 1.0 | world | medium | 2024-01-01 |  | test |  |
| 2 | Oak grew. | fact | 1.0 | world | medium | 2025-01-01 |  | test |  |
<!--- gbrain:facts:end -->
`;
  await db.putPage(slug, { type: 'note', title: 'Evergreen', compiled_truth, timeline: '' });
  await db.executeRaw(`INSERT INTO facts
    (source_id,entity_slug,source_markdown_slug,row_num,fact,source,visibility,valid_from)
    VALUES ($1,$2,$2,1,'Pine grew.','test','world','2024-01-01'),
           ($1,$2,$2,2,'Oak grew.','test','world','2025-01-01')`, [sourceId, slug]);
  const [first] = await db.executeRaw<{ id: number }>(
    'SELECT id FROM facts WHERE source_markdown_slug=$1 AND row_num=1', [slug]);
  const id = first!.id;
  const pause = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  // Pause only the first caller right after its initial read of the fact row.
  const delayed: PGLiteEngine = Object.create(db);
  delayed.transaction = db.transaction.bind(db);
  const read = db.executeRaw.bind(db);
  delayed.executeRaw = async <T>(...args: Parameters<typeof read>) => {
    const rows = await read<T>(...args);
    if (args[0].includes('FROM facts WHERE id = $1')) {
      pause.resolve();
      await release.promise;
    }
    return rows;
  };
  const replace = (engine: PGLiteEngine, date: string) =>
    forgetFactInFence(engine, id, { supersededBy: { rowNum: 2, validUntil: new Date(date) } });
  const later = replace(delayed, '2031-01-01');
  await pause.promise;
  const winner = await replace(db, '2030-01-01').finally(() => release.resolve());
  const loser = await later;
  expect(winner.ok).toBe(true);
  const [row] = await read<{ kept: boolean }>(
    'SELECT valid_until = $2::timestamptz AS kept FROM facts WHERE id=$1', [id, '2030-01-01T00:00:00Z']);
  expect(row!.kept).toBe(true);
  const body = (await db.readLiveStoredBody(sourceId, slug, false))!.compiled_truth;
  expect({ ok: loser.ok, path: loser.path, winner: body.includes('2030-01-01'), loser: body.includes('2031-01-01') })
    .toEqual({ ok: false, path: 'already_expired', winner: true, loser: false });
});
