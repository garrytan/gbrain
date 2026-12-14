import { expect, test } from 'bun:test';
import { sameStatements } from './helpers/same-statements.ts';
import * as factsPurge from '../src/core/engine-sql/facts-purge.ts';
import * as repairApplies from '../src/core/engine-sql/repair-applies.ts';
import * as purge from '../src/core/engine-sql/part7b-7375-p.ts';
import { UNVERIFIED_ARCHIVE_SQL } from '../src/core/source-delete.ts';
import type { EngineRawRead } from '../src/core/engine-sql/cli-reads-ops.ts';

/**
 * Master SQL pins for the 7.3 purge reads (area 7375 group p). Every text below is copied from the master callers at
 * 509054b0be (git show 509054b0be:<file>), never regenerated from the helpers: purged-page-facts.ts (the two statements,
 * rendered through the same builders), purged-change-reasons.ts, belief/purge-mirror.ts, destructive-guard.ts and
 * uncommitted-deletions.ts. listWithdrawalSlugs and listActivePositionedFactIds are master helpers (facts-purge.ts,
 * repair-applies.ts) the members delegate to; their rendered text is pinned here, and the caller predicate they stand for
 * (withdrawal.ts planFactWithdrawal) reads `$4` where the helper reads the one-row `q.subject` relation it binds.
 */
type Call = { text: string; params: unknown[] };
function recorder(...answers: unknown[][]): { raw: EngineRawRead; calls: Call[] } {
  const calls: Call[] = [];
  const queue = [...answers];
  const raw = (async (text: string, params: unknown[] = []) => { calls.push({ text, params }); return queue.shift() ?? []; }) as unknown as EngineRawRead;
  return { raw, calls };
}

const CLASSIFY = "\n    SELECT f.id, f.source_id, split_part(f.context, ' \u2014 ', 1) AS slug, f.fact, f.context, f.entity_slug, f.visibility, f.source,\n           (EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = f.source_id AND w.visibility = f.visibility AND (w.subject = '*' OR w.subject = f.entity_slug) AND w.fact_hash = fp.fp) OR EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = f.source_id AND w.visibility = f.visibility AND (w.subject = '*' OR w.subject = f.entity_slug) AND w.fact_hash = fp.fp_v1)) AS withdrawn, f.superseded_by IS NOT NULL AS superseded, EXISTS (SELECT 1 FROM facts g WHERE g.superseded_by = f.id) AS referenced,\n           EXISTS (SELECT 1 FROM open_loops o WHERE o.fact_id = f.id) AS open_loop, EXISTS (SELECT 1 FROM page_purges pp WHERE pp.source_id = f.source_id AND pp.slug = split_part(f.context, ' \u2014 ', 1) AND pp.purged_at >= f.created_at) AS purged\n      FROM facts f\n      CROSS JOIN LATERAL (SELECT gbrain_fact_fingerprint(f.fact) AS fp, gbrain_fact_fingerprint_v1(f.fact) AS fp_v1 OFFSET 0) fp\n     WHERE f.source_id = ANY($1::text[]) AND f.expired_at IS NULL AND f.source_markdown_slug IS NULL AND f.source IN ('mcp:put_page', 'sync:import', 'file_upload', 'code_import')\n     AND split_part(f.context, ' \u2014 ', 1) <> '' AND split_part(f.context, ' \u2014 ', 1) !~ '[[:space:]]' AND (strpos(split_part(f.context, ' \u2014 ', 1), '/') > 0 OR EXISTS (SELECT 1 FROM page_purges pp WHERE pp.source_id = f.source_id AND pp.slug = split_part(f.context, ' \u2014 ', 1) AND pp.purged_at >= f.created_at))\n     AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = split_part(f.context, ' \u2014 ', 1)) AND ($2::bigint[] IS NULL OR f.id = ANY($2::bigint[]))\n     ORDER BY f.source_id, split_part(f.context, ' \u2014 ', 1), f.id";
const COUNT = "WITH f AS MATERIALIZED (\n    SELECT f.id, f.source_id, f.fact, f.context, f.entity_slug, f.visibility, f.superseded_by, f.created_at FROM facts f\n     WHERE f.source_id = ANY($1::text[]) AND f.expired_at IS NULL AND f.source_markdown_slug IS NULL AND f.source IN ('mcp:put_page', 'sync:import', 'file_upload', 'code_import')\n       AND split_part(f.context, ' \u2014 ', 1) <> '' AND split_part(f.context, ' \u2014 ', 1) !~ '[[:space:]]' AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = split_part(f.context, ' \u2014 ', 1)))\n    SELECT EXISTS (SELECT 1 FROM page_purges pp WHERE pp.source_id = f.source_id AND pp.slug = split_part(f.context, ' \u2014 ', 1) AND pp.purged_at >= f.created_at) AS purged FROM f CROSS JOIN LATERAL (SELECT gbrain_fact_fingerprint(f.fact) AS fp, gbrain_fact_fingerprint_v1(f.fact) AS fp_v1 OFFSET 0) fp WHERE (strpos(split_part(f.context, ' \u2014 ', 1), '/') > 0 OR EXISTS (SELECT 1 FROM page_purges pp WHERE pp.source_id = f.source_id AND pp.slug = split_part(f.context, ' \u2014 ', 1) AND pp.purged_at >= f.created_at)) AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id IS NOT DISTINCT FROM f.source_id AND w.visibility IS NOT DISTINCT FROM f.visibility AND (w.subject = '*' OR w.subject = f.entity_slug) AND w.fact_hash = fp.fp) AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id IS NOT DISTINCT FROM f.source_id AND w.visibility IS NOT DISTINCT FROM f.visibility AND (w.subject = '*' OR w.subject = f.entity_slug) AND w.fact_hash = fp.fp_v1) AND NOT (f.superseded_by IS NOT NULL OR EXISTS (SELECT 1 FROM facts g WHERE g.superseded_by = f.id) OR EXISTS (SELECT 1 FROM open_loops o WHERE o.fact_id = f.id)) LIMIT $2";

test('listPurgedPageFactCandidates keeps the master classify statement and bind vector', async () => {
  const { raw, calls } = recorder();
  await purge.listPurgedPageFactCandidates(raw, ['src'], [5]);
  sameStatements(calls, [{ text: CLASSIFY, params: [['src'], [5]] }]);
  await purge.listPurgedPageFactCandidates(raw, ['src', 'other'], null);
  sameStatements([calls[1]!], [{ text: CLASSIFY, params: [['src', 'other'], null] }]);
});

test('countPurgedPageFacts keeps the master count statement, binds cap + 1 and counts the first cap rows', async () => {
  const { raw, calls } = recorder([{ purged: true }, { purged: false }, { purged: true }, { purged: true }]);
  expect(await purge.countPurgedPageFacts(raw, ['src'], 3)).toEqual({ evidenced: 2, ambiguous: 1, capped: true });
  sameStatements(calls, [{ text: COUNT, params: [['src'], 4] }]);
  const again = recorder([{ purged: false }]);
  expect(await purge.countPurgedPageFacts(again.raw, ['src'], 3)).toEqual({ evidenced: 0, ambiguous: 1, capped: false });
});

test('listVersionsByChangeReason keeps the master statement and numbers the version ids', async () => {
  const { raw, calls } = recorder([{ id: '7', slug: 'notes/a', source_path: null, reason: 'r' }]);
  expect(await purge.listVersionsByChangeReason(raw, 'src', ['r', 's'])).toEqual([{ id: 7, slug: 'notes/a', source_path: null, reason: 'r' }]);
  expect(calls).toEqual([{ text: "SELECT v.id, p.slug, v.source_path, v.change_reason AS reason FROM page_versions v JOIN pages p ON p.id = v.page_id\n      WHERE p.source_id = $1 AND v.change_reason = ANY($2::text[]) ORDER BY v.id", params: ['src', ['r', 's']] }]);
});

test('readPurgeReplaySchema runs the five master probes in the replay order', async () => {
  const { raw, calls } = recorder([{ name: 'files' }], [{ present: true }], [{ present: false }], [{ present: true }], [{ present: false }]);
  expect(await purge.readPurgeReplaySchema(raw, ['op_checkpoints', 'files'])).toEqual({ stores: ['files'], changeReason: true, persistenceBrain: false, derivationInputs: true, beliefEvents: false });
  expect(calls).toEqual([
    { text: 'SELECT t AS name FROM unnest($1::text[]) AS t WHERE to_regclass(t) IS NOT NULL', params: [['op_checkpoints', 'files']] },
    { text: `SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'page_versions' AND column_name = 'change_reason') AS present`, params: [] },
    { text: "SELECT to_regclass('persistence_brain') IS NOT NULL AS present", params: [] },
    { text: "SELECT to_regclass('derivation_inputs') IS NOT NULL AS present", params: [] },
    { text: "SELECT to_regclass('belief_events') IS NOT NULL AS present", params: [] },
  ]);
});

test('listActivePositionedFactIds (master helper) keeps the extractor-facts statement', async () => {
  const { raw, calls } = recorder([{ id: '3' }]);
  expect(await repairApplies.listActivePositionedFactIds(raw, [3, 4])).toEqual([3]);
  expect(calls).toEqual([{ text: 'SELECT id FROM facts WHERE id=ANY($1::bigint[]) AND expired_at IS NULL AND row_num IS NOT NULL', params: [[3, 4]] }]);
});

test('listWithdrawalSlugs (master helper) keeps its rendered statement and bind order', async () => {
  const { raw, calls } = recorder([{ slug: 'people/x' }]);
  expect(await factsPurge.listWithdrawalSlugs(raw, 'src', 'world', 'abc', 'people/x')).toEqual([{ slug: 'people/x' }]);
  expect(calls).toEqual([{ text: "SELECT DISTINCT COALESCE(source_markdown_slug, entity_slug) AS slug FROM facts CROSS JOIN (SELECT $1::text AS subject) q\n    WHERE source_id=$2 AND visibility=$3 AND gbrain_fact_fingerprint(fact)=$4 AND (q.subject='*' OR entity_slug=q.subject OR (COALESCE(strpos(facts.entity_slug, '/') = 0 AND NOT EXISTS (SELECT 1 FROM pages unbacked_page\n    WHERE unbacked_page.source_id = facts.source_id AND unbacked_page.slug = facts.entity_slug AND unbacked_page.deleted_at IS NULL), false) AND NOT (starts_with(q.subject, 'memory/members/') OR q.subject = 'memory/scope')) OR ((starts_with(COALESCE(facts.source_markdown_slug, ''), 'memory/members/') OR COALESCE(facts.source_markdown_slug, '') = 'memory/scope') AND source_markdown_slug=q.subject)) AND expired_at IS NULL\n      AND COALESCE(source_markdown_slug, entity_slug) IS NOT NULL", params: ['people/x', 'src', 'world', 'abc'] }]);
});

test('listExpiredArchivedSources selects what both master statements selected, ordered by id', async () => {
  const { raw, calls } = recorder([{ id: 'a', incarnation: 'i', config: {}, local_path: null }]);
  expect(await purge.listExpiredArchivedSources(raw)).toEqual([{ id: 'a', incarnation: 'i', config: {}, local_path: null }]);
  // master: `SELECT id,incarnation FROM sources WHERE ${EXPIRED_ARCHIVE_SQL} ORDER BY id` and `SELECT id, config, local_path FROM sources WHERE ... ORDER BY id`
  expect(calls).toEqual([{ text: `SELECT id, incarnation, config, local_path FROM sources WHERE archived = true AND archived_at > '1970-01-02'::timestamptz\n  AND archive_expires_at > '1970-01-02'::timestamptz AND archive_expires_at <= now() ORDER BY id`, params: [] }]);
});

test('listUnverifiedArchivedSourceIds keeps the master statement; the written-out predicate equals source-delete.ts', async () => {
  const { raw, calls } = recorder([{ id: 'a' }, { id: 'b' }]);
  expect(await purge.listUnverifiedArchivedSourceIds(raw)).toEqual(['a', 'b']);
  expect(calls).toEqual([{ text: `SELECT id FROM sources WHERE archived = true AND (archived_at IS NULL OR archived_at <= '1970-01-02'::timestamptz\n  OR archive_expires_at IS NULL OR archive_expires_at <= '1970-01-02'::timestamptz) ORDER BY id`, params: [] }]);
  expect(calls[0]!.text).toBe(`SELECT id FROM sources WHERE ${UNVERIFIED_ARCHIVE_SQL} ORDER BY id`);
});

const OAUTH = `SELECT client_id, client_name, (deleted_at IS NOT NULL) AS deleted
       FROM oauth_clients
       WHERE source_id = $1
       ORDER BY client_id`;
const OAUTH_FALLBACK = `SELECT client_id, client_name FROM oauth_clients
         WHERE source_id = $1
         ORDER BY client_id`;
const schemaError = (message: string, code: string) => Object.assign(new Error(message), { code });

test('listSourceOAuthClients keeps the master statement, then its deleted_at fallback, and answers no clients where the table or source_id is missing', async () => {
  const first = recorder([{ client_id: 'c1', client_name: 'n1', deleted: true }]);
  expect(await purge.listSourceOAuthClients(first.raw, 's')).toEqual([{ client_id: 'c1', client_name: 'n1', deleted: true }]);
  expect(first.calls).toEqual([{ text: OAUTH, params: ['s'] }]);
  const calls: Call[] = [];
  const fallback = (async (text: string, params: unknown[] = []) => {
    calls.push({ text, params });
    if (calls.length === 1) throw schemaError('column "deleted_at" does not exist', '42703');
    return [{ client_id: 'c2', client_name: 'n2' }];
  }) as unknown as EngineRawRead;
  expect(await purge.listSourceOAuthClients(fallback, 's')).toEqual([{ client_id: 'c2', client_name: 'n2', deleted: false }]);
  expect(calls).toEqual([{ text: OAUTH, params: ['s'] }, { text: OAUTH_FALLBACK, params: ['s'] }]);
  const noTable = (async () => { throw schemaError('relation "oauth_clients" does not exist', '42P01'); }) as unknown as EngineRawRead;
  expect(await purge.listSourceOAuthClients(noTable, 's')).toEqual([]);
  const noColumn = (async () => { throw schemaError('column "source_id" does not exist', '42703'); }) as unknown as EngineRawRead;
  expect(await purge.listSourceOAuthClients(noColumn, 's')).toEqual([]);
  const other = (async () => { throw schemaError('boom', 'XX000'); }) as unknown as EngineRawRead;
  await expect(purge.listSourceOAuthClients(other, 's')).rejects.toThrow('boom');
});

test('readSourceDeleteImpact runs the master statements in order, reads files only where the table exists and tolerates a missing facts table', async () => {
  const { raw, calls } = recorder([{ id: 's', name: 'S' }], [{ n: 2 }], [{ n: 5 }], [{ n: 4 }], [{ exists: true }], [{ n: 3 }], [{ n: 1 }]);
  expect(await purge.readSourceDeleteImpact(raw, 's')).toEqual({ id: 's', name: 'S', pages: 2, chunks: 5, embeddings: 4, files: 3, facts: 1 });
  expect(calls).toEqual([
    { text: `SELECT id, name FROM sources WHERE id = $1`, params: ['s'] },
    { text: `SELECT COUNT(*)::int AS n FROM pages WHERE source_id = $1`, params: ['s'] },
    { text: `SELECT COUNT(*)::int AS n FROM content_chunks cc
     JOIN pages p ON cc.page_id = p.id
     WHERE p.source_id = $1`, params: ['s'] },
    { text: `SELECT COUNT(*)::int AS n FROM content_chunks cc
     JOIN pages p ON cc.page_id = p.id
     WHERE p.source_id = $1 AND cc.embedding IS NOT NULL`, params: ['s'] },
    { text: `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = 'files'
     ) AS exists`, params: [] },
    { text: `SELECT COUNT(*)::int AS n FROM files WHERE source_id = $1`, params: ['s'] },
    { text: `SELECT COUNT(*)::int AS n FROM facts WHERE source_id = $1`, params: ['s'] },
  ]);
  const none = recorder([]);
  expect(await purge.readSourceDeleteImpact(none.raw, 'gone')).toBeNull();
  expect(none.calls).toHaveLength(1);
  const answers: unknown[][] = [[{ id: 's', name: 'S' }], [], [], [], [{ exists: false }]];
  const missingFacts = (async (text: string) => {
    if (text.includes('FROM facts')) throw schemaError('relation "facts" does not exist', '42P01');
    return answers.shift() ?? [];
  }) as unknown as EngineRawRead;
  expect(await purge.readSourceDeleteImpact(missingFacts, 's')).toEqual({ id: 's', name: 'S', pages: 0, chunks: 0, embeddings: 0, files: 0, facts: 0 });
});

/** uncommitted-deletions.ts scanUncommittedDeletions' tombstone read at master; master sent `LIMIT ${window + 1}`. */
const TOMBSTONES = (limit: number): string => "SELECT p.id, p.slug, p.source_path, p.source_uri, p.deleted_at, p.knowledge_revision::text AS revision, (EXISTS (SELECT 1 FROM op_checkpoints sdt WHERE sdt.op = 'sync-delete-tombstone'\n      AND sdt.fingerprint = p.id::text AND p.deleted_at = (sdt.completed_keys->0->>'deleted_at')::timestamptz)\n    OR EXISTS (SELECT 1 FROM persistence_requests sdr WHERE sdr.source_id = p.source_id AND sdr.slug = p.slug AND sdr.page_id = p.id\n      AND sdr.intent IS NOT NULL AND NOT sdr.compacted AND sdr.state = 'committed' AND sdr.intent->>'kind' = 'managed_sync_delete'\n      AND sdr.completed_at >= p.deleted_at)) AS by_sync\n    FROM pages p WHERE p.source_id=$1 AND p.deleted_at IS NOT NULL AND NULLIF(btrim(p.source_path), '') IS NOT NULL AND ($2::bigint IS NULL OR p.id < $2::bigint)\n    ORDER BY p.id DESC LIMIT " + limit;

test('listFileTombstones keeps the master statement, its limit and its cursor bind, and reads each row as the caller did', async () => {
  const { raw, calls } = recorder([{ id: '9', slug: 'notes/a', source_path: 'a.md', source_uri: undefined, deleted_at: new Date('2026-01-02T03:04:05.678Z'), revision: 'r', by_sync: true }]);
  expect(await purge.listFileTombstones(raw, 'src', { before: 10, limit: 5 })).toEqual([
    { id: 9, slug: 'notes/a', source_path: 'a.md', source_uri: null, deleted_at: '2026-01-02T03:04:05.678Z', revision: 'r', by_sync: true }]);
  sameStatements(calls, [{ text: TOMBSTONES(5), params: ['src', 10] }]);
  const first = recorder();
  await purge.listFileTombstones(first.raw, 'src', { before: null, limit: 0 });
  sameStatements(first.calls, [{ text: TOMBSTONES(1), params: ['src', null] }]);
  expect(first.calls[0]!.params).toEqual(['src', null, null, 1]);
});
