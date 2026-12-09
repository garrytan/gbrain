/** Exact SQL/bind recorder coverage for the finite later-guard repair variants. */
import { expect, test } from 'bun:test';
import { countConversationPagesToExtract } from '../src/core/engine-sql/facts-conversation.ts';
import { readRepairBusyRows } from '../src/core/engine-sql/repair-busy.ts';

const PENDING = `SELECT slug, intent->>'path' AS path, intent->>'sourcePath' AS source_path,
        intent->'renameFrom'->>'slug' AS rename_slug, intent->'renameFrom'->>'sourcePath' AS rename_source_path
      FROM persistence_requests WHERE source_id=$1 AND NOT (id = ANY($2::uuid[])) AND (state IN ('queued','deferred','running','recovering') OR recovery IS NOT NULL) ORDER BY sequence`;
const PENDING_IGNORE = `SELECT slug, intent->>'path' AS path, intent->>'sourcePath' AS source_path,
        intent->'renameFrom'->>'slug' AS rename_slug, intent->'renameFrom'->>'sourcePath' AS rename_source_path
      FROM persistence_requests WHERE source_id=$1 AND NOT (id = ANY($2::uuid[])) AND (state IN ('deferred','running','recovering') OR recovery IS NOT NULL OR (state='queued' AND (operation='submit_job' OR COALESCE(intent->>'kind','') LIKE 'managed_sync_%' OR intent ? 'renameFrom'))) ORDER BY sequence`;
const CURSORS = `SELECT completed_keys->0->>'runId' AS run_id, completed_keys->0->>'index' AS index
      FROM op_checkpoints WHERE op='managed-sync' AND COALESCE(completed_keys->0->>'done','false')<>'true'
        AND completed_keys->0->>'sourceId'=$1 AND completed_keys->0->>'incarnation'=$2 ORDER BY fingerprint COLLATE "C"`;
const HELDS = `SELECT completed_keys->0->>'path' AS path FROM op_checkpoints
      WHERE op=$1 AND completed_keys->0->>'source_id'=$2 AND completed_keys->0->>'incarnation'=$3 ORDER BY fingerprint COLLATE "C"`;
const CRON_TEMPLATE = `(NOT $6::boolean OR NOT (
    p.frontmatter->'transcript_archive'->>'harness' = 'openclaw'
    AND (p.frontmatter->'transcript_archive'->>'cron_job' IS NOT NULL OR p.slug ~ '^conversations/openclaw/[0-9]{4}-[0-9]{2}-[0-9]{2}/cron-[^/]+-[0-9a-f]{8}(-p[0-9]+)?$')
    AND NOT (
      (trim(both '-' from regexp_replace(regexp_replace(lower(trim(coalesce(p.frontmatter->'transcript_archive'->>'cron_job', ''))), '[^a-z0-9._-]+', '-', 'g'), '-+', '-', 'g')) <> '' AND trim(both '-' from regexp_replace(regexp_replace(lower(trim(coalesce(p.frontmatter->'transcript_archive'->>'cron_job', ''))), '[^a-z0-9._-]+', '-', 'g'), '-+', '-', 'g')) = ANY($7::text[]))
      OR (p.frontmatter->'transcript_archive'->>'cron_job' IS NULL AND char_length(coalesce(lower((regexp_match(p.slug, '^conversations/openclaw/[0-9]{4}-[0-9]{2}-[0-9]{2}/cron-([^/]+?)-[0-9a-f]{8}(?:-p[0-9]+)?$'))[1]), '')) BETWEEN 1 AND 22 AND coalesce(lower((regexp_match(p.slug, '^conversations/openclaw/[0-9]{4}-[0-9]{2}-[0-9]{2}/cron-([^/]+?)-[0-9a-f]{8}(?:-p[0-9]+)?$'))[1]), '') = ANY($7::text[]))
    )
  ))`;
const COUNT = `SELECT count(*)::int AS n FROM pages p
    WHERE p.source_id=$1 AND p.deleted_at IS NULL AND p.type=ANY($2::text[])
      AND ${CRON_TEMPLATE}
      AND ($3::boolean OR NOT EXISTS (SELECT 1 FROM facts f WHERE f.source_id=p.source_id AND f.source_markdown_slug=p.slug
        AND f.source LIKE 'cli:extract-conversation-facts%' AND f.source IN ($4,$5) AND f.expired_at IS NULL))`;
type Statement = { text: string; params: unknown[] };

async function busyCapture(opts: { excludeIds?: readonly string[]; ignoreNonSyncQueued?: boolean }, cursor: boolean): Promise<Statement[]> {
  const calls: Statement[] = [];
  const exec = { async executeRaw(text: string, params: unknown[]) {
    calls.push({ text, params });
    if (text === CURSORS) return cursor ? [{ run_id: 'run-a', index: '0' }] : [];
    if (text === HELDS) return [{ path: 'people/held.md' }, { path: null }];
    return [];
  } };
  await readRepairBusyRows(exec as never, 'source-a', 'inc-a', opts);
  return calls;
}

test('repair busy preserves exact pending variants, deduped excludes, and no-cursor branch', async () => {
  const duplicate = '00000000-0000-4000-8000-000000000001';
  expect(await busyCapture({ excludeIds: [duplicate, duplicate] }, false)).toEqual([
    { text: PENDING, params: ['source-a', [duplicate]] },
    { text: CURSORS, params: ['source-a', 'inc-a'] },
  ]);
  expect(await busyCapture({ ignoreNonSyncQueued: true }, false)).toEqual([
    { text: PENDING_IGNORE, params: ['source-a', []] },
    { text: CURSORS, params: ['source-a', 'inc-a'] },
  ]);
});

test('repair busy preserves exact pending variant and held query when a cursor exists', async () => {
  expect(await busyCapture({ excludeIds: [], ignoreNonSyncQueued: true }, true)).toEqual([
    { text: PENDING_IGNORE, params: ['source-a', []] },
    { text: CURSORS, params: ['source-a', 'inc-a'] },
    { text: HELDS, params: ['sync-hold', 'source-a', 'inc-a'] },
  ]);
});

test('cron policy preserves exact SQL and all option bind shapes', async () => {
  for (const [opts, flag, allowed] of [
    [{}, false, []],
    [{ excludeCron: false }, false, []],
    [{ excludeCron: true }, true, []],
    [{ excludeCron: true, allowedCronJobs: ['daily', 'nightly'] }, true, ['daily', 'nightly']],
  ] as const) {
    const calls: Statement[] = [];
    const raw = async (text: string, params: unknown[]) => { calls.push({ text, params }); return [{ n: 7 }]; };
    expect(await countConversationPagesToExtract(raw as never, 'source-a', ['note'], false, opts)).toBe(7);
    expect(calls).toEqual([{ text: COUNT, params: ['source-a', ['note'], false,
      'cli:extract-conversation-facts:terminal:v2', 'cli:extract-conversation-facts:non-extractable:v2', flag, allowed] }]);
  }
});
