import { expect, test } from 'bun:test';
import { sameStatements } from './helpers/same-statements.ts';
import * as takesReads from '../src/core/engine-sql/takes-reads.ts';
import * as t from '../src/core/engine-sql/part7b-7375-t.ts';

/**
 * Master pins for part 7b group t (7.5 takes, versions and receipt reads). Each statement below is copied from the caller at
 * master 509054b0be (`git show 509054b0be:<file>`), never from the helper: the helper must keep the text and the bind vector.
 */
type Raw = Parameters<typeof t.readVersionContent>[0];
type Call = { text: string; params: unknown[] };
function recorder(rows: unknown[] = []): { raw: Raw; calls: Call[] } {
  const calls: Call[] = [];
  const raw = { executeRaw: async (text: string, params: unknown[] = []) => { calls.push({ text, params }); return rows; } } as unknown as Raw;
  return { raw, calls };
}

// src/core/repair/accepted-takes.ts, candidates()
const MASTER_REMOVALS = `SELECT p.id::int AS proposal_id, r.source_id, r.slug, r.page_id::int AS page_id,
      (r.intent->>'row_num')::int AS row_num, r.id::text AS receipt_id, p.before_state->>'change' AS change,
      p.before_state->>'writer_tier' AS writer_tier
    FROM trust_proposals p
    JOIN persistence_requests r ON r.operation = 'takes_remove' AND r.state = 'committed' AND r.source_id = p.source_id
      AND r.intent->>'trust_accept' = p.id::text AND r.page_id IS NOT NULL AND (r.intent->>'row_num') ~ '^[0-9]+$'
    WHERE p.action = 'forget' AND p.target_table = 'takes' AND p.status = 'accepted' AND p.proposer <> 'takes_remove'
      AND p.before_state->>'change' IN ('deactivated', 'replaced') AND p.source_id = ANY($1::text[])
      AND ($2::bigint IS NULL OR p.id = $2::bigint)
    ORDER BY p.id`;
// src/core/repair/accepted-takes.ts, archivedRow()
const MASTER_ARCHIVED = `SELECT id::int AS id, body_storage, compiled_truth, timeline FROM page_versions
      WHERE page_id = $1 AND archived_write_request_id::text = $2 ORDER BY id DESC LIMIT 1`;
// src/core/repair/accepted-takes.ts, restoreTake() (the same text is now also the existence check of livePage())
const MASTER_TIER = 'SELECT id::int AS id, trust_tier FROM takes WHERE page_id = $1 AND row_num = $2';
// src/core/repair/take-supersession.ts, readPage() and candidatePages()
const MASTER_POINTERS = 'SELECT row_num, superseded_by FROM takes WHERE page_id = $1';
const MASTER_RECEIPTS = `SELECT outcome->>'old_row' AS old_row, outcome->>'new_row' AS new_row FROM persistence_requests
      WHERE operation = 'takes_supersede' AND state = 'committed' AND source_id = $1
        AND (page_id = $2 OR (page_id IS NULL AND slug = $3))`;
const MASTER_CANDIDATES = `SELECT p.id, p.source_id, p.slug FROM pages p
      WHERE p.source_id = ANY($1::text[]) AND p.deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM takes t WHERE t.page_id = p.id AND (t.active = false OR t.source ILIKE '%superseded by #%'))
      ORDER BY p.id`;
// src/core/repair/overwritten-edits.ts, versionMarkdown()
const MASTER_CONTENT = 'SELECT body_storage, title, type, compiled_truth, timeline, frontmatter, tags FROM page_versions WHERE id=$1 AND page_id=$2';
// src/core/repair/redacted-facts.ts, pageTexts(): the statement carried VERSIONS_PER_PAGE (50) in its text
const MASTER_RETAINED = `SELECT id, compiled_truth FROM page_versions
    WHERE page_id=$1 AND compiled_truth IS NOT NULL ORDER BY id DESC LIMIT 50`;
// src/core/repair/content-receipt-root.ts, verdicts() and apply()
const MASTER_BINDING = `SELECT s.incarnation::text AS incarnation,p.brain_id,c.key,c.value,w.owner_host_id::text AS owner_host_id,w.manifest,h.local_path AS worktree_root,b.relative_path
         FROM sources s JOIN persistence_brain p ON p.singleton=1
         JOIN config c ON c.key='shared_skills.content.v1.'||s.id||'.'||s.incarnation::text
         JOIN persistence_source_bindings b ON b.source_id=s.id AND b.source_incarnation=s.incarnation
         JOIN persistence_worktrees w ON w.id=b.worktree_id
         JOIN persistence_host_bindings h ON h.worktree_id=w.id AND h.host_id=w.owner_host_id
        WHERE s.id=$1`;
const MASTER_LOCK = 'SELECT value FROM config WHERE key=$1 FOR UPDATE';

test('listAcceptedTakeRemovals keeps its master statement and bind vector, with and without a proposal id', async () => {
  const { raw, calls } = recorder();
  await takesReads.listAcceptedTakeRemovals(raw, ['a', 'b'], null);
  await takesReads.listAcceptedTakeRemovals(raw, ['a'], 7);
  expect(calls).toEqual([{ text: MASTER_REMOVALS, params: [['a', 'b'], null] }, { text: MASTER_REMOVALS, params: [['a'], 7] }]);
});

test('readArchivedVersionBody keeps its master statement and bind vector and answers the first row or null', async () => {
  const { raw, calls } = recorder([{ id: 4, body_storage: 'inline', compiled_truth: 'x', timeline: '' }]);
  expect(await t.readArchivedVersionBody(raw, 9, 'receipt-1')).toEqual({ id: 4, body_storage: 'inline', compiled_truth: 'x', timeline: '' });
  expect(calls).toEqual([{ text: MASTER_ARCHIVED, params: [9, 'receipt-1'] }]);
  expect(await t.readArchivedVersionBody(recorder([]).raw, 9, 'receipt-1')).toBeNull();
});

test('readTakeRowTier keeps its master statement and bind vector and answers the first row or null', async () => {
  const { raw, calls } = recorder([{ id: 3, trust_tier: 'agent' }]);
  expect(await takesReads.readTakeRowTier(raw, 9, 2)).toEqual({ id: 3, trust_tier: 'agent' });
  expect(calls).toEqual([{ text: MASTER_TIER, params: [9, 2] }]);
  expect(await takesReads.readTakeRowTier(recorder([]).raw, 9, 2)).toBeNull();
});

test('listTakePointers, listTakeSupersedeReceipts and listTakeSupersessionCandidates keep their master statements and bind vectors', async () => {
  const { raw, calls } = recorder([{ id: 1, source_id: 'default', slug: 'notes/a' }]);
  await takesReads.listTakePointers(raw, 9);
  await takesReads.listTakeSupersedeReceipts(raw, 'default', 9, 'notes/a');
  expect(await takesReads.listTakeSupersessionCandidates(raw, ['default', 'other'])).toEqual([{ id: 1, source_id: 'default', slug: 'notes/a' }]);
  expect(calls).toEqual([
    { text: MASTER_POINTERS, params: [9] },
    { text: MASTER_RECEIPTS, params: ['default', 9, 'notes/a'] },
    { text: MASTER_CANDIDATES, params: [['default', 'other']] },
  ]);
});

test('readVersionContent keeps its master statement and bind vector and answers the first row or null', async () => {
  const row = { body_storage: 'inline', title: 'T', type: 'note', compiled_truth: 'c', timeline: '', frontmatter: {}, tags: [] };
  const { raw, calls } = recorder([row]);
  expect(await t.readVersionContent(raw, 5, 9)).toEqual(row);
  expect(calls).toEqual([{ text: MASTER_CONTENT, params: [5, 9] }]);
  expect(await t.readVersionContent(recorder([]).raw, 5, 9)).toBeNull();
});

test('listRetainedVersionBodies at the redacted-facts limit sends its master statement and bind vector, and refuses a limit that is not a whole number', async () => {
  const { raw, calls } = recorder([{ id: 2, compiled_truth: 'c' }]);
  expect(await t.listRetainedVersionBodies(raw, 9, 50)).toEqual([{ id: 2, compiled_truth: 'c' }]);
  sameStatements(calls, [{ text: MASTER_RETAINED, params: [9] }]);
  for (const limit of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) await expect(t.listRetainedVersionBodies(raw, 9, limit)).rejects.toThrow('limit must be a non-negative whole number');
  expect(calls).toHaveLength(1);
});

test('readContentReceiptBinding and readConfigForUpdate keep their master statements and bind vectors', async () => {
  const binding = { incarnation: 'i', brain_id: 'b', key: 'k', value: 'v', owner_host_id: 'h', manifest: null, worktree_root: '/w', relative_path: '' };
  const bound = recorder([binding]);
  expect(await t.readContentReceiptBinding(bound.raw, 'default')).toEqual(binding);
  expect(bound.calls).toEqual([{ text: MASTER_BINDING, params: ['default'] }]);
  expect(await t.readContentReceiptBinding(recorder([]).raw, 'default')).toBeNull();
  const locked = recorder([{ value: 'v' }]);
  expect(await t.readConfigForUpdate(locked.raw, 'k')).toBe('v');
  expect(locked.calls).toEqual([{ text: MASTER_LOCK, params: ['k'] }]);
  expect(await t.readConfigForUpdate(recorder([]).raw, 'k')).toBeNull();
});
