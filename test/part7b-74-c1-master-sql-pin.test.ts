import { expect, test } from 'bun:test';
import * as c1 from '../src/core/engine-sql/part7b-74-c1.ts';
import type { SqlExecutor } from '../src/core/engine-sql/executor.ts';

/**
 * The statements and binds the group c1 members must keep: each text is the one master (509054b0be) ran as `executeRaw`
 * in generations/repair.ts, fence-repair/hold-fix.ts, repair/fences.ts and repair/slug-conflicts.ts, written out here and
 * never taken from the helpers. One bind differs from master by form only: the `--since` instant, which master sent as
 * the caller's text and the helper sends as the same instant in `YYYY-MM-DDTHH:MM:SS.ffffffZ` (listHeldGenerationRows
 * does the same), so a spelling Postgres read in the session time zone refuses on every engine.
 */
type Call = { text: string; params: unknown[] };
function recorder(rows: unknown[][] = []): { exec: SqlExecutor; calls: Call[] } {
  const calls: Call[] = [];
  const exec = { executeRaw: async (text: string, params: unknown[] = []) => { calls.push({ text, params }); return rows.shift() ?? []; } } as unknown as SqlExecutor;
  return { exec, calls };
}

const UNMATCHED = (where: string) => `SELECT g.id, g.source_id, g.owner_key, g.activation_id, g.completeness->'unmatched' AS unmatched FROM derived_generations g
      WHERE g.source_id = ANY($1::text[]) AND g.kind = $2 AND g.state = 'live' AND jsonb_typeof(g.completeness->'unmatched') = 'array'${where} ORDER BY g.id`;
const RESTORABLE = (where: string) => `SELECT g.id, g.source_id, g.owner_key, g.generation, p.id AS prev_id, p.generation AS prev_generation
         FROM derived_generations g JOIN derived_generations p ON p.superseded_by = g.id AND p.state = 'superseded'
        WHERE g.source_id = ANY($1::text[]) AND g.kind = $2 AND g.state = 'live'${where} ORDER BY g.id`;

test('readGenerationItemsByIds keeps planRestore\'s statement: no row order, one bigint array bind', async () => {
  const { exec, calls } = recorder([[{ generation_id: 7, item_key: 'k', identity_hash: 'h', action: 'kept', preimage: null }]]);
  expect(await c1.readGenerationItemsByIds(exec, [7, 9])).toEqual([{ generation_id: 7, item_key: 'k', identity_hash: 'h', action: 'kept', preimage: null }]);
  expect(calls).toEqual([{ text: 'SELECT generation_id, item_key, identity_hash, action, preimage FROM derived_generation_items WHERE generation_id = ANY($1::bigint[])', params: [[7, 9]] }]);
});

test('listUnmatchedGenerationRows keeps unmatchedPredecessors\' statement with the selector in selectorSql order', async () => {
  const { exec, calls } = recorder([[], []]);
  await c1.listUnmatchedGenerationRows(exec, ['s1', 's2'], 'synthesis', {});
  await c1.listUnmatchedGenerationRows(exec, ['s1'], 'synthesis', { runId: 'r1', since: '2026-03-01T00:00:00Z', ownerKey: 'k1', id: 7 });
  expect(calls).toEqual([
    { text: UNMATCHED(''), params: [['s1', 's2'], 'synthesis'] },
    { text: UNMATCHED(' AND g.run_id = $3 AND g.created_at >= $4::timestamptz AND g.owner_key = $5 AND g.id = $6'), params: [['s1'], 'synthesis', 'r1', '2026-03-01T00:00:00.000000Z', 'k1', 7] },
  ]);
});

test('listRestorableGenerationRows keeps the restore listing\'s statement with the selector or one entry\'s id', async () => {
  const { exec, calls } = recorder([[], [], []]);
  await c1.listRestorableGenerationRows(exec, ['s1'], 'atom', {});
  await c1.listRestorableGenerationRows(exec, ['s1'], 'atom', { runId: 'r1', ownerKey: 'k1' });
  await c1.listRestorableGenerationRows(exec, ['s1'], 'atom', { id: 4 });
  expect(calls).toEqual([
    { text: RESTORABLE(''), params: [['s1'], 'atom'] },
    { text: RESTORABLE(' AND g.run_id = $3 AND g.owner_key = $4'), params: [['s1'], 'atom', 'r1', 'k1'] },
    { text: RESTORABLE(' AND g.id = $3'), params: [['s1'], 'atom', 4] },
  ]);
});

test('the selector refuses a since that is not an instant with a zone, before any statement', async () => {
  const { exec, calls } = recorder();
  await expect(c1.listRestorableGenerationRows(exec, ['s1'], 'atom', { since: '2026-03-01' })).rejects.toThrow('since must be an ISO 8601 instant');
  await expect(c1.listUnmatchedGenerationRows(exec, ['s1'], 'atom', { since: 'yesterday' })).rejects.toThrow('since must be an ISO 8601 instant');
  expect(calls).toEqual([]);
});

test('readHeldGenerationProposal keeps applyEntry\'s statement and answers null for no row', async () => {
  const { exec, calls } = recorder([[{ proposal: [], hold_id: 'h' }], []]);
  expect(await c1.readHeldGenerationProposal(exec, 12)).toEqual({ proposal: [], hold_id: 'h' });
  expect(await c1.readHeldGenerationProposal(exec, 13)).toBeNull();
  expect(calls).toEqual([
    { text: `SELECT proposal, hold_id FROM derived_generations WHERE id=$1 AND state='held'`, params: [12] },
    { text: `SELECT proposal, hold_id FROM derived_generations WHERE id=$1 AND state='held'`, params: [13] },
  ]);
});

test('readLastFinishedJobAt keeps hold-fix.ts\'s statement, with the job name in the text and no bind', async () => {
  const { exec, calls } = recorder([[{ at: '2026-03-01T00:00:00Z' }], []]);
  expect(await c1.readLastFinishedJobAt(exec, 'autopilot-global-maintenance')).toBe('2026-03-01T00:00:00Z');
  expect(await c1.readLastFinishedJobAt(exec, 'autopilot-global-maintenance')).toBeNull();
  expect(calls[0]).toEqual({ text: `SELECT to_char(max(finished_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at
    FROM minion_jobs WHERE name='autopilot-global-maintenance' AND status='completed'`, params: [] });
  await expect(c1.readLastFinishedJobAt(exec, 'other' as 'autopilot-global-maintenance')).rejects.toThrow('global maintenance job only');
  expect(calls).toHaveLength(2);
});

test('readOldestSyncHoldAt keeps each caller\'s statement with its hold code in the text and the sources as the one bind', async () => {
  const { exec, calls } = recorder([[{ held_at: '2026-03-01T00:00:00.000Z' }], [{ held_at: null }]]);
  expect(await c1.readOldestSyncHoldAt(exec, 'invalid_fence', ['a', 'b'])).toBe('2026-03-01T00:00:00.000Z');
  expect(await c1.readOldestSyncHoldAt(exec, 'frontmatter_slug_conflict', ['a'])).toBeNull();
  expect(calls).toEqual([
    { text: `SELECT min(completed_keys->0->>'held_at') AS held_at FROM op_checkpoints
    WHERE op='sync-hold' AND completed_keys->0->>'code'='invalid_fence' AND completed_keys->0->>'source_id'=ANY($1::text[])`, params: [['a', 'b']] },
    { text: `SELECT min(completed_keys->0->>'held_at') AS held_at FROM op_checkpoints
    WHERE op='sync-hold' AND completed_keys->0->>'code'='frontmatter_slug_conflict' AND completed_keys->0->>'source_id'=ANY($1::text[])`, params: [['a']] },
  ]);
  await expect(c1.readOldestSyncHoldAt(exec, 'git_gap' as 'invalid_fence', ['a'])).rejects.toThrow('invalid_fence and frontmatter_slug_conflict holds only');
  expect(calls).toHaveLength(2);
});
