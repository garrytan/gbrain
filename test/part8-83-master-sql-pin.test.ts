/**
 * Part 8 8.3: the exact master SQL text and bind vector each moved sources statement must keep. The texts below were
 * copied out of the callers at origin/master 3e8ae6933e (sources-ops.ts insertApiSource, commands/sync/full.ts,
 * commands/doctor/checks/origin-twins.ts, commands/sync/preflight.ts, belief/purge.ts and sources-not-readable.ts, where
 * each ran through `engine.executeRaw`), never produced from the helpers.
 *
 * These six members live in the part 8.3 mixin facade (engine-sql/part8-83-facade.ts), which the RLS scope inventory
 * scan cannot see, so their per-statement coverage lives here and in test/engine-parity/part8-83-served.test.ts
 * (the same three-arm answer check) instead of the RLS-role SQL case table.
 */
import { expect, test } from 'bun:test';
import * as sources from '../src/core/engine-sql/sources.ts';
import type { SqlExecutor } from '../src/core/engine-sql/executor.ts';
import { unscopedExecutor } from '../src/core/engine-sql/brands.ts';
import { quarantineFilterFragment } from '../src/core/quarantine.ts';
import { remoteReadFloorSql } from '../src/core/search/private-visibility.ts';

type Call = { text: string; params: unknown[] };
function recorder(rows: unknown[][] = []): { exec: SqlExecutor; calls: Call[] } {
  const calls: Call[] = [];
  const exec = { executeRaw: async (text: string, params: unknown[] = []) => { calls.push({ text, params }); return rows.shift() ?? []; } } as unknown as SqlExecutor;
  return { exec, calls };
}
const unscoped = (exec: SqlExecutor) => unscopedExecutor(exec, 'part8-83 master sql pin');

test('listSourcePathRows retains its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[{ id: 'a', local_path: '/x' }]]);
  expect(await sources.listSourcePathRows(unscoped(exec))).toEqual([{ id: 'a', local_path: '/x' }]);
  expect(calls).toEqual([{ text: `SELECT id,local_path FROM sources WHERE local_path IS NOT NULL`, params: [] }]);
});

test('listSourcePathPages retains its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[{ slug: 's', source_path: 'p.md' }]]);
  expect(await sources.listSourcePathPages(unscoped(exec), 'src')).toEqual([{ slug: 's', source_path: 'p.md' }]);
  expect(calls).toEqual([{ text: `SELECT slug, source_path FROM pages WHERE source_id = $1 AND source_path IS NOT NULL AND deleted_at IS NULL`, params: ['src'] }]);
});

test('readFirstSourceId keeps its master statement, with the tie-break id taken in byte order', async () => {
  const master = `SELECT id FROM sources ORDER BY (id = 'default') DESC, id LIMIT 1`;
  const { exec, calls } = recorder([[{ id: 'default' }], []]);
  expect(await sources.readFirstSourceId(unscoped(exec))).toBe('default');
  expect(await sources.readFirstSourceId(unscoped(exec))).toBeNull();
  // The one deliberate difference from master: `id` becomes `id COLLATE "C"`, so every engine picks the same source.
  const expected = master.replace(', id LIMIT 1', `, id COLLATE "C" LIMIT 1`);
  expect(expected).not.toBe(master);
  expect(calls).toEqual([{ text: expected, params: [] }, { text: expected, params: [] }]);
});

test('writeSourceSyncHeartbeat retains its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[]]);
  await sources.writeSourceSyncHeartbeat(exec, 'src');
  expect(calls).toEqual([{ text: `UPDATE sources SET last_sync_at = now() WHERE id = $1`, params: ['src'] }]);
});

test('advanceSourcePurgeEpoch retains its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[{ purge_epoch: '4' }], []]);
  expect(await sources.advanceSourcePurgeEpoch(exec, 'src')).toBe('4');
  expect(await sources.advanceSourcePurgeEpoch(exec, 'gone')).toBeNull();
  const text = `UPDATE sources SET purge_epoch = purge_epoch + 1 WHERE id = $1 RETURNING purge_epoch`;
  expect(calls).toEqual([{ text, params: ['src'] }, { text, params: ['gone'] }]);
});

/** sources-not-readable.ts on master, verbatim: the text and the single bind it ran with. */
function masterNotReadable(readable: readonly string[], facts: boolean, excludePrivate: boolean): Call {
  const readableFacts = facts
    ? ` OR EXISTS (SELECT 1 FROM facts WHERE source_id = ANY($1::text[]) AND visibility = 'world'
                       AND expired_at IS NULL AND (valid_until IS NULL OR valid_until > now()))`
    : '';
  const visible = ` AND ${quarantineFilterFragment('p')}` + (excludePrivate ? ` AND ${remoteReadFloorSql('p')}` : '');
  return {
    text: `SELECT CASE WHEN EXISTS (SELECT 1 FROM pages p WHERE p.source_id = ANY($1::text[]) AND p.deleted_at IS NULL${visible})${readableFacts} THEN false
                   ELSE EXISTS (SELECT 1 FROM pages p JOIN sources s ON s.id = p.source_id
                                 WHERE p.deleted_at IS NULL AND s.archived IS NOT TRUE AND NOT (p.source_id = ANY($1::text[]))${visible})
              END AS refuse`,
    params: [readable],
  };
}

/** The member numbers each use of the readable list as its own placeholder; master reused `$1` and bound the list once. */
function renumbered(master: Call): Call {
  let uses = 0;
  const text = master.text.replace(/\$1::text\[\]/g, () => `$${++uses}::text[]`);
  return { text, params: Array.from({ length: uses }, () => master.params[0]) };
}

for (const facts of [false, true]) {
  for (const excludePrivate of [false, true]) {
    test(`readSourcesNotReadable retains its master statement (facts=${facts}, excludePrivate=${excludePrivate})`, async () => {
      const readable = ['a', 'b'];
      const { exec, calls } = recorder([[{ refuse: true }]]);
      expect(await sources.readSourcesNotReadable(unscoped(exec), readable, { facts, excludePrivate })).toBe(true);
      const master = masterNotReadable(readable, facts, excludePrivate);
      expect(calls).toEqual([renumbered(master)]);
      // Same text apart from the placeholder numbers, and each placeholder binds the same readable list master bound.
      expect(calls[0]!.text.replace(/\$\d+::text\[\]/g, '$1::text[]')).toBe(master.text);
    });
  }
}

test('readSourcesNotReadable answers false for no row and for refuse = false', async () => {
  const { exec } = recorder([[], [{ refuse: false }]]);
  expect(await sources.readSourcesNotReadable(unscoped(exec), ['a'], { facts: false, excludePrivate: false })).toBe(false);
  expect(await sources.readSourcesNotReadable(unscoped(exec), ['a'], { facts: false, excludePrivate: false })).toBe(false);
});
