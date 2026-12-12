import { expect, test } from 'bun:test';
import { readRepairBusyRows } from '../src/core/engine-sql/repair-busy.ts';
import { listFactRowsByIds, readReindexSpendInputs } from '../src/core/engine-sql/part7b-74-c2.ts';

/**
 * The statements and binds group c2's helpers send, pinned against the callers of master 509054b0be: `loadRepairBusySet`
 * (src/core/persistence/repair-busy.ts) and `estimateReindexSpend` (src/core/reindex-consent.ts). The busy statements are
 * master's text with one addition each: an ORDER BY the Rust store also applies (the caller only builds sets from the rows).
 * `listFactRowsByIds` had no SQL caller on master: its text is the one this group chose and pins.
 */
type Call = { text: string; params: unknown[] };
function recorder(rows: unknown[][] = []) {
  const calls: Call[] = [];
  const raw = { executeRaw: async (text: string, params: unknown[] = []) => { calls.push({ text, params }); return rows.shift() ?? []; } };
  return { raw: raw as never, calls };
}

const MASTER_PENDING_HEAD = `SELECT slug, intent->>'path' AS path, intent->>'sourcePath' AS source_path,
        intent->'renameFrom'->>'slug' AS rename_slug, intent->'renameFrom'->>'sourcePath' AS rename_source_path
      FROM persistence_requests WHERE source_id=$1 AND NOT (id = ANY($2::uuid[])) AND `;
const MASTER_ALL_OPEN = `(state IN ('queued','deferred','running','recovering') OR recovery IS NOT NULL)`;
const MASTER_SYNC_ONLY = `(state IN ('deferred','running','recovering') OR recovery IS NOT NULL OR (state='queued' AND (operation='submit_job' OR COALESCE(intent->>'kind','') LIKE 'managed_sync_%' OR intent ? 'renameFrom')))`;
const MASTER_CURSORS = `SELECT completed_keys->0->>'runId' AS run_id, completed_keys->0->>'index' AS index
      FROM op_checkpoints WHERE op='managed-sync' AND COALESCE(completed_keys->0->>'done','false')<>'true'
        AND completed_keys->0->>'sourceId'=$1 AND completed_keys->0->>'incarnation'=$2`;
const MASTER_HELD = `SELECT completed_keys->0->>'path' AS path FROM op_checkpoints
      WHERE op=$1 AND completed_keys->0->>'source_id'=$2 AND completed_keys->0->>'incarnation'=$3`;

test('readRepairBusyRows sends master\'s statements and binds, each with its sort, and skips the holds when no cursor is open', async () => {
  const { raw, calls } = recorder([[{ slug: 'a' }], []]);
  const rows = await readRepairBusyRows(raw, 'src', 'inc');
  expect(rows as unknown).toEqual({ pending: [{ slug: 'a' }], cursors: [], held: [] });
  expect(calls).toEqual([
    { text: `${MASTER_PENDING_HEAD}${MASTER_ALL_OPEN} ORDER BY sequence`, params: ['src', []] },
    { text: `${MASTER_CURSORS} ORDER BY fingerprint COLLATE "C"`, params: ['src', 'inc'] },
  ]);
});

test('readRepairBusyRows reads the held paths of an open cursor with the Git hold op and keeps only named paths', async () => {
  const { raw, calls } = recorder([[], [{ run_id: 'r1', index: '2' }], [{ path: 'x.md' }, { path: null }]]);
  const rows = await readRepairBusyRows(raw, 'src', 'inc');
  expect(rows).toEqual({ pending: [], cursors: [{ run_id: 'r1', index: '2' }], held: ['x.md'] });
  expect(calls[2]).toEqual({ text: `${MASTER_HELD} ORDER BY fingerprint COLLATE "C"`, params: ['sync-hold', 'src', 'inc'] });
});

test('readRepairBusyRows with ignoreNonSyncQueued sends master\'s narrower state filter and the de-duplicated excluded ids', async () => {
  const { raw, calls } = recorder();
  const ids = ['b0000000-0000-4000-8000-0000000000b1', 'b0000000-0000-4000-8000-0000000000b2'];
  await readRepairBusyRows(raw, 'src', 'inc', { excludeIds: [ids[0]!, ids[1]!, ids[0]!], ignoreNonSyncQueued: true });
  expect(calls[0]).toEqual({ text: `${MASTER_PENDING_HEAD}${MASTER_SYNC_ONLY} ORDER BY sequence`, params: ['src', ids] });
  const plain = recorder();
  await readRepairBusyRows(plain.raw, 'src', 'inc', { excludeIds: [] });
  expect(plain.calls[0]!.text).toBe(`${MASTER_PENDING_HEAD}${MASTER_ALL_OPEN} ORDER BY sequence`);
});

test('readReindexSpendInputs sends master\'s statement and binds and reads the counts as numbers', async () => {
  const { raw, calls } = recorder([[{ n: '3', chars: '120' }]]);
  expect(await readReindexSpendInputs(raw, 5, null)).toEqual({ pages: 3, chars: 120 });
  expect(calls).toEqual([{ text: `SELECT COUNT(*)::bigint AS n, COALESCE(SUM(LENGTH(compiled_truth) + LENGTH(timeline)), 0)::bigint AS chars
         FROM pages
        WHERE page_kind = 'markdown' AND (chunker_version < $1 OR contextual_retrieval_mode IS NULL)
          AND deleted_at IS NULL AND ($2::text IS NULL OR type = $2)`, params: [5, null] }]);
  expect(await readReindexSpendInputs(recorder([[]]).raw, 5, 'note')).toEqual({ pages: 0, chars: 0 });
});

test('listFactRowsByIds sends the whole-row statement by source and id, ordered by id', async () => {
  const { raw, calls } = recorder([[{ id: 1 }]]);
  expect((await listFactRowsByIds(raw, ['default'], [2, 1])) as unknown).toEqual([{ id: 1 }]);
  expect(calls).toEqual([{ text: 'SELECT * FROM facts WHERE source_id = ANY($1::text[]) AND id = ANY($2::bigint[]) ORDER BY id', params: [['default'], [2, 1]] }]);
});
