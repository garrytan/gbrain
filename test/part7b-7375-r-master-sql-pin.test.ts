import { expect, test } from 'bun:test';
import * as r from '../src/core/engine-sql/part7b-7375-r.ts';

/**
 * Master SQL pins for the group r members. Each text and bind vector below is copied from the caller at master 509054b0be
 * (`git show 509054b0be:<caller>`), never from the helper: repair/core.ts (readCursor, writeCursor, capacity,
 * repairRequestId), and, as later sections are added, the repair and purge-replay callers each member replaced.
 */
type Call = { text: string; params: unknown[] | undefined };
function recorder(rows: unknown[][] = []) {
  const calls: Call[] = [];
  const exec = { executeRaw: async (text: string, params?: unknown[]) => { calls.push({ text, params }); return (rows.shift() ?? []) as never[]; } };
  return { exec, calls };
}

test('repair/core.ts cursor statements are master\'s text and binds', async () => {
  const { exec, calls } = recorder([[{ completed_keys: [{ run_id: 'r' }] }], [], []]);
  expect(await r.readRepairCursor(exec as never, 'fp')).toEqual([{ run_id: 'r' }]);
  await r.writeRepairCursor(exec as never, 'fp', { kind: 'k', cursor: null, run_id: 'r' });
  await r.deleteRepairCursor(exec as never, 'fp');
  expect(calls).toEqual([
    { text: "SELECT completed_keys FROM op_checkpoints WHERE op='repair' AND fingerprint=$1", params: ['fp'] },
    { text: `INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES('repair',$1,$2::text::jsonb)
    ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys,updated_at=now()`, params: ['fp', JSON.stringify([{ kind: 'k', cursor: null, run_id: 'r' }])] },
    { text: "DELETE FROM op_checkpoints WHERE op='repair' AND fingerprint=$1", params: ['fp'] },
  ]);
  expect(await r.readRepairCursor(recorder([[]]).exec as never, 'none')).toBeNull();
});

test('repair/core.ts capacity and repairRequestId probes are master\'s text and binds', async () => {
  const { exec, calls } = recorder([[], []]);
  await r.readJournalCounterTotals(exec as never, ['brain', 'principal:x']);
  await r.listRequestStates(exec as never, 'local_cli', 'p', ['i1', 'i2']);
  expect(calls).toEqual([
    { text: 'SELECT key,lifetime_ids::text,terminal_bytes::text FROM persistence_counters WHERE key=ANY($1::text[])', params: [['brain', 'principal:x']] },
    { text: 'SELECT request_id::text AS request_id, state FROM persistence_requests WHERE principal_kind=$1 AND principal_id=$2 AND request_id=ANY($3::uuid[])', params: ['local_cli', 'p', ['i1', 'i2']] },
  ]);
});
