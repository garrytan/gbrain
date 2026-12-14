// Captures the SQL text each old caller sent (ef8e1f9fa3 held-reads.ts) and each new member sends, then compares bytes.
import { readHeldPages as oldPages, stampHeldHits as oldStamp } from '/var/tmp/j14/scratch/s10a/old-held-reads.ts';
import { readHeldPageRows, readHeldHitRows, HELD_PAGES_SQL } from '/code/garrytan/gbrain/src/core/engine-sql/persistence-journal.ts';
import { createHash } from 'node:crypto';
const cap: Array<{ sql: string; params: unknown[] }> = [];
const rec = { executeRaw: async (sql: string, params: unknown[]) => { cap.push({ sql, params }); return []; } };
const old = { ...rec, readLastFinishedJobAt: async () => null, readHeldCoverageRows: async () => [{ source_id: 'default', count: 1, stale: 1, fences: 0, concurrent: 0, stalled: 0, dirty: 0, drift: 0 }] } as never;
await oldPages(old, [3, 1]);
await oldStamp(old, [{ page_id: 1 }], { sourceId: 'default' }, { all: false, types: ['t'], patterns: ['p'], pageIds: [], exactTopPageId: null, imageArm: false });
const [oldP, oldH] = cap.splice(0);
await readHeldPageRows(rec as never, ['1', '3']);
await readHeldHitRows(rec as never, { pageIds: ['1'], sourceIds: ['default'], types: ['t'], patterns: ['p'] });
const [newP, newH] = cap.splice(0);
const h = (s: string) => createHash('sha256').update(s).digest('hex');
console.log(JSON.stringify({
  pages: { equal: oldP.sql === newP.sql, exported: HELD_PAGES_SQL === oldP.sql, sha256: h(newP.sql), bytes: Buffer.byteLength(newP.sql), paramsEqual: JSON.stringify(oldP.params) === JSON.stringify(newP.params), params: newP.params },
  hits: { equal: oldH.sql === newH.sql, sha256: h(newH.sql), bytes: Buffer.byteLength(newH.sql), paramsEqual: JSON.stringify(oldH.params) === JSON.stringify(newH.params), params: newH.params },
  oldHitsSha: h(oldH.sql), oldPagesSha: h(oldP.sql), collate: /COLLATE/.test(newP.sql + newH.sql),
}, null, 1));
