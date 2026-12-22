/**
 * #13091 — unit tests for `copyMigrationFiles`, `countMigrationFiles`,
 * `tableColumns`, `verifyTarget` files parity, `targetHasFileRows`,
 * `reportFileRowFailures`, and `formatFilesSummaryDetail`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { copyMigrationFiles, verifyTarget } from '../src/commands/migrate-engine.ts';
import {
  countMigrationFiles,
  formatFilesSummaryDetail,
  reportFileRowFailures,
  tableColumns,
  targetHasFileRows,
} from '../src/commands/migrate-files.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { noteSchemaVersion } from '../src/core/migrate-pending.ts';
import {
  __aliasPolicyEngineCountForTests,
  __resetPrivateVisibilityCacheForTests,
  readHonorAliases,
  withCallerAccess,
} from '../src/core/search/private-visibility.ts';
import { withEnv } from './helpers/with-env.ts';

let source: PGLiteEngine;
let target: PGLiteEngine;
let v282Source: PGLiteEngine;

beforeAll(async () => {
  source = new PGLiteEngine();
  await source.connect({});
  await source.initSchema();
  target = new PGLiteEngine();
  await target.connect({});
  await target.initSchema();
  v282Source = new PGLiteEngine();
  await v282Source.connect({});
  await v282Source.initSchema();
}, 120_000);

afterEach(() => {
  __resetPrivateVisibilityCacheForTests();
  _resetCliExitVerdictForTests();
  process.exitCode = 0;
});

afterAll(async () => {
  await source.disconnect();
  await target.disconnect();
  await v282Source.disconnect();
  source = undefined as unknown as PGLiteEngine;
  target = undefined as unknown as PGLiteEngine;
  v282Source = undefined as unknown as PGLiteEngine;
  __resetPrivateVisibilityCacheForTests();
});

async function resetBrains(): Promise<void> {
  __resetPrivateVisibilityCacheForTests();
  for (const eng of [source, target]) {
    await eng.executeRaw('DELETE FROM files');
    await eng.executeRaw('DELETE FROM pages');
    await eng.executeRaw('DELETE FROM access_rules');
    await eng.executeRaw('DELETE FROM access_pending_coverage');
    await eng.executeRaw('DELETE FROM access_members');
    await eng.executeRaw("DELETE FROM config WHERE key IN ('visibility.honor_aliases', 'search.remote_private_pages', 'access.owner_member', 'access.owner_reads_restricted', 'access.members_read_lineage', 'access.restrictions_present', 'access.serves', 'access.serves_derived', 'access.serves_since', 'access.requester_scope_enforce', 'mcp.stdio_member', 'mcp.stdio_may_act_for', 'room_access')");
    await eng.executeRaw("DELETE FROM sources WHERE id <> 'default'");
  }
}

function remoteReadCtx(engine: BrainEngine): OperationContext {
  return {
    engine,
    config: { engine: 'pglite' },
    remote: true,
  } as unknown as OperationContext;
}

describe('copyMigrationFiles (#13091)', () => {
  test('copies live and unsorted files columns cleanly, remaps page_id across sources, handles NULL metadata and >4GiB BIGINT, excludes soft-deleted pages, and converges idempotently', async () => {
    await resetBrains();
    for (const eng of [source, target]) {
      await eng.executeRaw(`INSERT INTO sources (id, name, config)
        VALUES ('alpha', 'Alpha', '{}'::jsonb), ('beta', 'Beta', '{}'::jsonb)`);
    }

    // Create pages in opposite insertion order on target so pages.id values deliberately diverge from source.
    await source.putPage('people/alice-example', { type: 'person', title: 'Alice Alpha', compiled_truth: 'a', frontmatter: {} }, { sourceId: 'alpha' });
    await source.putPage('people/alice-example', { type: 'person', title: 'Alice Beta', compiled_truth: 'b', frontmatter: {} }, { sourceId: 'beta' });
    await source.putPage('notes/deleted-example', { type: 'note', title: 'Deleted', compiled_truth: 'd', frontmatter: {} }, { sourceId: 'default' });

    await target.putPage('notes/spacer-1', { type: 'note', title: 'Spacer 1', compiled_truth: 's1', frontmatter: {} }, { sourceId: 'default' });
    await target.putPage('notes/spacer-2', { type: 'note', title: 'Spacer 2', compiled_truth: 's2', frontmatter: {} }, { sourceId: 'default' });
    await target.putPage('people/alice-example', { type: 'person', title: 'Alice Beta', compiled_truth: 'b', frontmatter: {} }, { sourceId: 'beta' });
    await target.putPage('people/alice-example', { type: 'person', title: 'Alice Alpha', compiled_truth: 'a', frontmatter: {} }, { sourceId: 'alpha' });

    const srcAlpha = (await source.getPage('people/alice-example', { sourceId: 'alpha' }))!;
    const srcBeta = (await source.getPage('people/alice-example', { sourceId: 'beta' }))!;
    const srcDeleted = (await source.getPage('notes/deleted-example', { sourceId: 'default' }))!;
    const tgtAlpha = (await target.getPage('people/alice-example', { sourceId: 'alpha' }))!;
    const tgtBeta = (await target.getPage('people/alice-example', { sourceId: 'beta' }))!;
    expect(srcAlpha.id).not.toBe(tgtAlpha.id);
    expect(srcBeta.id).not.toBe(tgtBeta.id);

    // Seed stale row on target to verify delete-and-recopy removes leftovers
    await target.upsertFile({
      source_id: 'default', page_slug: 'notes/stale', filename: 'stale.png',
      storage_path: 'default/notes/stale/stale.png', mime_type: 'image/png', size_bytes: 10, content_hash: 'sha256:stale', metadata: {},
    });

    await source.executeRaw(
      `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata, created_at)
       VALUES ('alpha', 'people/alice-example', $1, 'img.png', 'alpha/img.png', 'image/png', 1024, 'sha256:a', '{"k":"v","n":1}'::jsonb, '2025-01-02T03:04:05.678901Z'::timestamptz),
              ('beta', 'people/alice-example', $2, 'img.png', 'beta/img.png', 'image/png', 5368709120, 'sha256:b', '{}'::jsonb, '2025-02-03T04:05:06Z'::timestamptz),
              ('default', NULL, NULL, 'empty.bin', 'unsorted/empty.bin', NULL, 0, 'sha256:c', '{}'::jsonb, '2025-03-04T05:06:07Z'::timestamptz),
              ('default', 'notes/deleted-example', $3, 'gone.png', 'notes/deleted-example/gone.png', 'image/png', NULL, 'sha256:d', '{"deleted":true}'::jsonb, '2025-04-05T06:07:08Z'::timestamptz)`,
      [srcAlpha.id, srcBeta.id, srcDeleted.id],
    );
    await source.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [srcDeleted.id]);

    // Simulate a degraded source with SQL NULL in files.metadata
    await source.executeRaw('ALTER TABLE files ALTER COLUMN metadata DROP NOT NULL');
    await source.executeRaw("UPDATE files SET metadata = NULL WHERE storage_path = 'unsorted/empty.bin'");

    try {
      let ticks = 0;
      const first = await copyMigrationFiles(source, target, () => { ticks++; });
      expect(first).toEqual({ copied: 3, failed: [], table_missing: false, skipped: 1 });
      expect(ticks).toBe(3);

      // Idempotent re-run converges to exact same rows without PK/storage_path conflict
      const second = await copyMigrationFiles(source, target);
      expect(second).toEqual({ copied: 3, failed: [], table_missing: false, skipped: 1 });

      expect(await countMigrationFiles(source)).toBe(3);
      expect(await countMigrationFiles(target)).toBe(3);

      const rows = await target.executeRaw<{
        id: number; source_id: string; page_slug: string | null; page_id: number | null;
        storage_path: string; size_bytes: string | null; metadata_type: string; metadata_text: string;
        created_at_utc: string;
      }>(
        `SELECT id, source_id, page_slug, page_id, storage_path, size_bytes::text AS size_bytes,
                jsonb_typeof(metadata) AS metadata_type, metadata::text AS metadata_text,
                to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_utc
           FROM files ORDER BY id`,
      );
      expect(rows).toHaveLength(3);
      const byPath = new Map(rows.map((r) => [r.storage_path, r]));
      expect(Number(byPath.get('alpha/img.png')!.page_id)).toBe(tgtAlpha.id);
      expect(JSON.parse(byPath.get('alpha/img.png')!.metadata_text)).toEqual({ k: 'v', n: 1 });
      expect(byPath.get('alpha/img.png')!.created_at_utc).toBe('2025-01-02T03:04:05.678901Z');
      expect(Number(byPath.get('beta/img.png')!.page_id)).toBe(tgtBeta.id);
      expect(byPath.get('beta/img.png')!.size_bytes).toBe('5368709120');
      expect(byPath.get('unsorted/empty.bin')!.size_bytes).toBe('0');
      expect(byPath.get('unsorted/empty.bin')!.page_id).toBeNull();
      expect(byPath.get('unsorted/empty.bin')!.metadata_type).toBe('object');
      expect(JSON.parse(byPath.get('unsorted/empty.bin')!.metadata_text)).toEqual({});
      expect(byPath.has('notes/deleted-example/gone.png')).toBe(false);

      // Post-copy insert must advance past MAX(id)
      const maxId = Math.max(...rows.map((r) => Number(r.id)));
      const fresh = await target.upsertFile({
        source_id: 'default', page_slug: null, filename: 'next.txt',
        storage_path: 'unsorted/next.txt', mime_type: 'text/plain', size_bytes: 5, content_hash: 'sha256:next', metadata: {},
      });
      expect(fresh.id).toBeGreaterThan(maxId);
    } finally {
      await source.executeRaw("UPDATE files SET metadata = '{}'::jsonb WHERE metadata IS NULL");
      await source.executeRaw('ALTER TABLE files ALTER COLUMN metadata SET NOT NULL');
    }
  }, 60_000);

  test('attachments of soft-deleted visibility:private and readable_by-restricted pages are excluded and never become readable to remote file_list callers', async () => {
    await resetBrains();
    await source.putPage('notes/public-live', { type: 'note', title: 'Public', compiled_truth: 'public', frontmatter: {} });
    await source.putPage('notes/private-deleted', {
      type: 'note', title: 'Private Deleted', compiled_truth: 'secret', frontmatter: { visibility: 'private' },
    });
    await source.putPage('notes/restricted-deleted', {
      type: 'note', title: 'Restricted Deleted', compiled_truth: 'restricted', frontmatter: { readable_by: ['alice-example'] },
    });
    await target.putPage('notes/public-live', { type: 'note', title: 'Public', compiled_truth: 'public', frontmatter: {} });

    const pubPage = (await source.getPage('notes/public-live'))!;
    const privPage = (await source.getPage('notes/private-deleted'))!;
    const restPage = (await source.getPage('notes/restricted-deleted'))!;

    await source.executeRaw(
      `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
       VALUES ('default', 'notes/public-live', $1, 'pub.png', 'default/notes/public-live/pub.png', 'image/png', 100, 'sha256:pub', '{}'::jsonb),
              ('default', 'notes/private-deleted', $2, 'secret.pdf', 'default/notes/private-deleted/secret.pdf', 'application/pdf', 200, 'sha256:priv', '{}'::jsonb),
              ('default', 'notes/restricted-deleted', NULL, 'restricted.pdf', 'default/notes/restricted-deleted/restricted.pdf', 'application/pdf', 300, 'sha256:rest', '{}'::jsonb)`,
      [pubPage.id, privPage.id],
    );
    await source.executeRaw('UPDATE pages SET deleted_at = now() WHERE id IN ($1, $2)', [privPage.id, restPage.id]);

    const sourceRemote = await operationsByName.file_list!.handler(remoteReadCtx(source), {}) as Array<{ storage_path: string }>;
    expect(sourceRemote.map((r) => r.storage_path)).toEqual(['default/notes/public-live/pub.png']);

    const copyRes = await copyMigrationFiles(source, target);
    expect(copyRes).toEqual({ copied: 1, failed: [], table_missing: false, skipped: 2 });
    expect(formatFilesSummaryDetail(copyRes)).toBe('1 (2 skipped: page soft-deleted)');
    expect(await countMigrationFiles(source)).toBe(1);
    expect(await countMigrationFiles(target)).toBe(1);

    const targetRemote = await operationsByName.file_list!.handler(remoteReadCtx(target), {}) as Array<{ storage_path: string }>;
    expect(targetRemote.map((r) => r.storage_path)).toEqual(['default/notes/public-live/pub.png']);
  }, 60_000);

  test('refuses to copy a live bound file unbound when its live page is absent on target', async () => {
    await resetBrains();
    await source.putPage('notes/private-live', {
      type: 'note', title: 'Private Live', compiled_truth: 'secret', frontmatter: { visibility: 'private' },
    });
    const privPage = (await source.getPage('notes/private-live'))!;
    await source.executeRaw(
      `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
       VALUES ('default', 'notes/private-live', $1, 'secret.pdf', 'default/notes/private-live/secret.pdf', 'application/pdf', 200, 'sha256:privlive', '{}'::jsonb)`,
      [privPage.id],
    );

    const res = await copyMigrationFiles(source, target);
    expect(res.copied).toBe(0);
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0]!.code).toBe('missing_target_page');
    expect(await targetHasFileRows(target)).toBe(false);
  }, 60_000);

  test('preserves unbound live attachment when another source has a soft-deleted public page with the same slug, and reports skipped soft-deleted count', async () => {
    await resetBrains();
    for (const eng of [source, target]) {
      await eng.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('beta', 'Beta', '{}'::jsonb)`);
    }
    await source.putPage('notes/index', { type: 'note', title: 'Default Live', compiled_truth: 'live', frontmatter: {} }, { sourceId: 'default' });
    await source.putPage('notes/index', { type: 'note', title: 'Beta Deleted Public', compiled_truth: 'gone', frontmatter: {} }, { sourceId: 'beta' });
    await target.putPage('notes/index', { type: 'note', title: 'Default Live', compiled_truth: 'live', frontmatter: {} }, { sourceId: 'default' });

    const betaDeleted = (await source.getPage('notes/index', { sourceId: 'beta' }))!;
    await source.executeRaw(
      `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
       VALUES ('default', 'notes/index', NULL, 'a.pdf', 'notes/index/a.pdf', 'application/pdf', 100, 'sha256:a', '{}'::jsonb),
              ('default', NULL, NULL, 'b.pdf', 'unsorted/b.pdf', 'application/pdf', 50, 'sha256:b', '{}'::jsonb),
              ('beta', 'notes/index', NULL, 'beta-deleted.pdf', 'beta/notes/index/beta-deleted.pdf', 'application/pdf', 75, 'sha256:bd', '{}'::jsonb)`,
    );
    await source.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [betaDeleted.id]);

    const res = await copyMigrationFiles(source, target);
    expect(res).toEqual({ copied: 2, failed: [], table_missing: false, skipped: 1 });
    expect(formatFilesSummaryDetail(res)).toBe('2 (1 skipped: page soft-deleted)');
    expect(await countMigrationFiles(source)).toBe(2);
    expect(await countMigrationFiles(target)).toBe(2);

    const rows = await target.executeRaw<{ storage_path: string }>('SELECT storage_path FROM files ORDER BY storage_path');
    expect(rows.map((r) => r.storage_path)).toEqual(['notes/index/a.pdf', 'unsorted/b.pdf']);
  }, 60_000);

  test('fails closed (target_read_guard_missing) when another source has a soft-deleted private or readable_by page with the same slug', async () => {
    await resetBrains();
    for (const eng of [source, target]) {
      await eng.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('beta', 'Beta', '{}'::jsonb), ('gamma', 'Gamma', '{}'::jsonb)`);
    }
    await source.putPage('notes/shared-priv', { type: 'note', title: 'Default Live', compiled_truth: 'live', frontmatter: {} }, { sourceId: 'default' });
    await source.putPage('notes/shared-priv', { type: 'note', title: 'Beta Deleted Private', compiled_truth: 'secret', frontmatter: { visibility: 'private' } }, { sourceId: 'beta' });
    await source.putPage('notes/shared-rest', { type: 'note', title: 'Default Live 2', compiled_truth: 'live', frontmatter: {} }, { sourceId: 'default' });
    await source.putPage('notes/shared-rest', { type: 'note', title: 'Gamma Deleted Restricted', compiled_truth: 'restricted', frontmatter: { readable_by: ['alice-example'] } }, { sourceId: 'gamma' });
    await target.putPage('notes/shared-priv', { type: 'note', title: 'Default Live', compiled_truth: 'live', frontmatter: {} }, { sourceId: 'default' });
    await target.putPage('notes/shared-rest', { type: 'note', title: 'Default Live 2', compiled_truth: 'live', frontmatter: {} }, { sourceId: 'default' });

    const betaDel = (await source.getPage('notes/shared-priv', { sourceId: 'beta' }))!;
    const gammaDel = (await source.getPage('notes/shared-rest', { sourceId: 'gamma' }))!;
    await source.executeRaw(
      `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
       VALUES ('default', 'notes/shared-priv', NULL, 'a.pdf', 'notes/shared-priv/a.pdf', 'application/pdf', 100, 'sha256:cp', '{}'::jsonb),
              ('default', 'notes/shared-rest', NULL, 'b.pdf', 'notes/shared-rest/b.pdf', 'application/pdf', 100, 'sha256:cr', '{}'::jsonb)`,
    );
    await source.executeRaw('UPDATE pages SET deleted_at = now() WHERE id IN ($1, $2)', [betaDel.id, gammaDel.id]);

    // Source denies remote file_list reads because beta/gamma have soft-deleted restricted pages with matching slugs
    const sourceRemote = await operationsByName.file_list!.handler(remoteReadCtx(source), {}) as Array<{ storage_path: string }>;
    expect(sourceRemote).toEqual([]);

    const res = await copyMigrationFiles(source, target);
    expect(res.copied).toBe(0);
    expect(res.skipped).toBe(0);
    expect(res.failed).toHaveLength(2);
    expect(res.failed.map((f) => f.code)).toEqual([
      'target_read_guard_missing',
      'target_read_guard_missing',
    ]);
    expect(await countMigrationFiles(source)).toBe(2);
    expect(await countMigrationFiles(target)).toBe(0);
    expect(await targetHasFileRows(target)).toBe(false);
    const targetRemote = await operationsByName.file_list!.handler(remoteReadCtx(target), {}) as Array<{ storage_path: string }>;
    expect(targetRemote).toEqual([]);
  }, 60_000);

  test('refuses to copy a page_slug-only (page_id NULL) file when its live private page is absent on target', async () => {
    await resetBrains();
    await source.putPage('notes/private-slug-only', {
      type: 'note', title: 'Private Slug Only', compiled_truth: 'secret', frontmatter: { visibility: 'private' },
    });
    await source.executeRaw(
      `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
       VALUES ('default', 'notes/private-slug-only', NULL, 'secret.pdf', 'default/notes/private-slug-only/secret.pdf', 'application/pdf', 200, 'sha256:privslug', '{}'::jsonb)`,
    );

    const sourceRemote = await operationsByName.file_list!.handler(remoteReadCtx(source), {}) as Array<{ storage_path: string }>;
    expect(sourceRemote).toEqual([]);

    const res = await copyMigrationFiles(source, target);
    expect(res.copied).toBe(0);
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0]!.code).toBe('missing_target_page');
    expect(await targetHasFileRows(target)).toBe(false);
    const targetRemote = await operationsByName.file_list!.handler(remoteReadCtx(target), {}) as Array<{ storage_path: string }>;
    expect(targetRemote).toEqual([]);
  }, 60_000);

  test('preserves exact microsecond created_at across non-ISO DateStyle and non-UTC TimeZone', async () => {
    await resetBrains();
    await source.executeRaw(
      `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata, created_at)
       VALUES ('default', NULL, NULL, 'd10.bin', 'unsorted/d10.bin', NULL, 10, 'sha256:d10', '{}'::jsonb, '2025-03-10T12:34:56.123456Z'::timestamptz),
              ('default', NULL, NULL, 'd25.bin', 'unsorted/d25.bin', NULL, 25, 'sha256:d25', '{}'::jsonb, '2025-03-25T12:34:56.654321Z'::timestamptz)`,
    );

    await source.executeRaw("SET DateStyle = 'German, DMY'");
    await source.executeRaw("SET TimeZone = 'Europe/Berlin'");
    try {
      const res = await copyMigrationFiles(source, target);
      expect(res).toEqual({ copied: 2, failed: [], table_missing: false, skipped: 0 });
    } finally {
      await source.executeRaw("SET DateStyle = 'ISO, MDY'");
      await source.executeRaw("SET TimeZone = 'UTC'");
    }

    const copied = await target.executeRaw<{ storage_path: string; utc: string }>(
      `SELECT storage_path, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS utc
         FROM files ORDER BY storage_path`,
    );
    expect(copied).toEqual([
      { storage_path: 'unsorted/d10.bin', utc: '2025-03-10T12:34:56.123456Z' },
      { storage_path: 'unsorted/d25.bin', utc: '2025-03-25T12:34:56.654321Z' },
    ]);
  }, 60_000);

  test('tableColumns resolves files across search_path when a leading schema is empty', async () => {
    await source.executeRaw('CREATE SCHEMA IF NOT EXISTS empty_leading_13091');
    await source.executeRaw('SET search_path TO empty_leading_13091, public');
    try {
      const cols = await tableColumns(source, 'files');
      expect(cols).toContain('storage_path');
      expect(cols).toContain('metadata');
    } finally {
      await source.executeRaw('SET search_path TO public');
      await source.executeRaw('DROP SCHEMA IF EXISTS empty_leading_13091 CASCADE');
    }
  }, 60_000);

  test('copies cleanly from a pre-v23 source files table without page_id or source_id columns', async () => {
    await resetBrains();
    await source.executeRaw('CREATE SCHEMA IF NOT EXISTS pre_v23_13091');
    await source.executeRaw(`CREATE TABLE pre_v23_13091.files (
      id SERIAL PRIMARY KEY,
      page_slug TEXT,
      filename TEXT NOT NULL,
      storage_path TEXT NOT NULL UNIQUE,
      mime_type TEXT,
      size_bytes BIGINT,
      content_hash TEXT NOT NULL,
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`);
    await source.putPage('notes/pre23-private', {
      type: 'note', title: 'Pre23 Private', compiled_truth: 'secret', frontmatter: { visibility: 'private' },
    });
    await source.executeRaw(
      `INSERT INTO pre_v23_13091.files (page_slug, filename, storage_path, mime_type, size_bytes, content_hash, metadata, created_at)
       VALUES (NULL, 'legacy.png', 'unsorted/legacy.png', 'image/png', 42, 'sha256:legacy', '{"v":22}'::jsonb, '2024-06-01T00:00:00.111222Z'::timestamptz),
              ('notes/pre23-private', 'secret.pdf', 'notes/pre23-private/secret.pdf', 'application/pdf', 99, 'sha256:p23priv', '{}'::jsonb, '2024-06-02T00:00:00Z'::timestamptz)`,
    );
    await source.executeRaw('SET search_path TO pre_v23_13091, public');
    try {
      const res = await copyMigrationFiles(source, target);
      expect(res.copied).toBe(1);
      expect(res.failed).toHaveLength(1);
      expect(res.failed[0]!.code).toBe('missing_target_page');
      expect(await countMigrationFiles(source)).toBe(2);
    } finally {
      await source.executeRaw('SET search_path TO public');
      await source.executeRaw('DROP SCHEMA IF EXISTS pre_v23_13091 CASCADE');
    }

    const rows = await target.executeRaw<{ source_id: string; page_id: number | null; storage_path: string; metadata_text: string }>(
      'SELECT source_id, page_id, storage_path, metadata::text AS metadata_text FROM files',
    );
    expect(rows).toEqual([
      { source_id: 'default', page_id: null, storage_path: 'unsorted/legacy.png', metadata_text: '{"v": 22}' },
    ]);
  }, 60_000);

  test('pre-v23 files table without source_id scopes soft-deleted exclusion to default source and still fails closed on cross-source restricted collisions', async () => {
    await resetBrains();
    for (const eng of [source, target]) {
      await eng.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('beta', 'Beta', '{}'::jsonb)`);
    }
    await source.executeRaw('CREATE SCHEMA IF NOT EXISTS pre_v23_xsrc_13091');
    await source.executeRaw(`CREATE TABLE pre_v23_xsrc_13091.files (
      id SERIAL PRIMARY KEY,
      page_slug TEXT,
      filename TEXT NOT NULL,
      storage_path TEXT NOT NULL UNIQUE,
      mime_type TEXT,
      size_bytes BIGINT,
      content_hash TEXT NOT NULL,
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`);
    await source.putPage('notes/pub-xsrc', { type: 'note', title: 'Def Live', compiled_truth: 'ok', frontmatter: {} }, { sourceId: 'default' });
    await source.putPage('notes/pub-xsrc', { type: 'note', title: 'Beta Del Pub', compiled_truth: 'gone', frontmatter: {} }, { sourceId: 'beta' });
    await source.putPage('notes/own-del', { type: 'note', title: 'Def Del', compiled_truth: 'gone', frontmatter: {} }, { sourceId: 'default' });
    await source.putPage('notes/priv-xsrc', { type: 'note', title: 'Def Live 2', compiled_truth: 'ok', frontmatter: {} }, { sourceId: 'default' });
    await source.putPage('notes/priv-xsrc', { type: 'note', title: 'Beta Del Priv', compiled_truth: 'secret', frontmatter: { visibility: 'private' } }, { sourceId: 'beta' });
    await target.putPage('notes/pub-xsrc', { type: 'note', title: 'Def Live', compiled_truth: 'ok', frontmatter: {} }, { sourceId: 'default' });
    await target.putPage('notes/priv-xsrc', { type: 'note', title: 'Def Live 2', compiled_truth: 'ok', frontmatter: {} }, { sourceId: 'default' });

    const betaDelPub = (await source.getPage('notes/pub-xsrc', { sourceId: 'beta' }))!;
    const defDelOwn = (await source.getPage('notes/own-del', { sourceId: 'default' }))!;
    const betaDelPriv = (await source.getPage('notes/priv-xsrc', { sourceId: 'beta' }))!;
    await source.executeRaw('UPDATE pages SET deleted_at = now() WHERE id IN ($1, $2, $3)', [betaDelPub.id, defDelOwn.id, betaDelPriv.id]);

    await source.executeRaw(
      `INSERT INTO pre_v23_xsrc_13091.files (page_slug, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
       VALUES ('notes/pub-xsrc', 'keep.pdf', 'notes/pub-xsrc/keep.pdf', 'application/pdf', 10, 'sha256:k', '{}'::jsonb),
              ('notes/own-del', 'skip.pdf', 'notes/own-del/skip.pdf', 'application/pdf', 10, 'sha256:s', '{}'::jsonb),
              ('notes/priv-xsrc', 'block.pdf', 'notes/priv-xsrc/block.pdf', 'application/pdf', 10, 'sha256:b', '{}'::jsonb)`,
    );
    await source.executeRaw('SET search_path TO pre_v23_xsrc_13091, public');
    try {
      const res = await copyMigrationFiles(source, target);
      expect(res.copied).toBe(1);
      expect(res.skipped).toBe(1);
      expect(res.failed).toHaveLength(1);
      expect(res.failed[0]!.code).toBe('target_read_guard_missing');
      expect(formatFilesSummaryDetail(res)).toBe('1 (1 FAILED, 1 skipped: page soft-deleted)');
      expect(await countMigrationFiles(source)).toBe(2);
    } finally {
      await source.executeRaw('SET search_path TO public');
      await source.executeRaw('DROP SCHEMA IF EXISTS pre_v23_xsrc_13091 CASCADE');
    }

    const copied = await target.executeRaw<{ storage_path: string }>('SELECT storage_path FROM files ORDER BY storage_path');
    expect(copied.map((r) => r.storage_path)).toEqual(['notes/pub-xsrc/keep.pdf']);
  }, 60_000);

  test('empty files table wipes stale target rows and returns copied=0', async () => {
    await resetBrains();
    await target.upsertFile({
      source_id: 'default', page_slug: null, filename: 'leftover.bin',
      storage_path: 'unsorted/leftover.bin', mime_type: null, size_bytes: 1, content_hash: 'sha256:l', metadata: {},
    });
    expect(await targetHasFileRows(target)).toBe(true);

    const res = await copyMigrationFiles(source, target);
    expect(res).toEqual({ copied: 0, failed: [], table_missing: false, skipped: 0 });
    expect(await targetHasFileRows(target)).toBe(false);
  }, 60_000);

  test('missing source files table returns table_missing=true, while missing target files table fails closed', async () => {
    const emptySchema = { executeRaw: async () => [] } as unknown as BrainEngine;
    const missingSrc = await copyMigrationFiles(emptySchema, target);
    expect(missingSrc).toEqual({ copied: 0, failed: [], table_missing: true });
    expect(formatFilesSummaryDetail(missingSrc)).toBe('0 (source schema predates the files table)');

    await expect(copyMigrationFiles(source, emptySchema)).rejects.toThrow(/missing the files table/i);

    const disjointTarget = {
      executeRaw: async () => [{ column_name: 'unrelated_col' }],
    } as unknown as BrainEngine;
    await expect(copyMigrationFiles(source, disjointTarget)).rejects.toThrow(/shares no columns/i);
  });

  test('targetHasFileRows returns false on 42P01 missing table and rethrows permission/capability errors', async () => {
    const missing = {
      executeRaw: async () => { throw Object.assign(new Error('relation "files" does not exist'), { code: '42P01' }); },
    } as unknown as BrainEngine;
    expect(await targetHasFileRows(missing)).toBe(false);

    const denied = Object.assign(new Error('permission denied for table files'), { code: '42501' });
    const deniedEngine = { executeRaw: async () => { throw denied; } } as unknown as BrainEngine;
    await expect(targetHasFileRows(deniedEngine)).rejects.toBe(denied);

    const capRefusal = Object.assign(new Error('capability missing'), { code: 'engine_capability_missing' });
    const capEngine = { executeRaw: async () => { throw capRefusal; } } as unknown as BrainEngine;
    await expect(targetHasFileRows(capEngine)).rejects.toBe(capRefusal);
  });

  test('countMigrationFiles throws on empty, blank, or non-numeric count results instead of skipping parity', async () => {
    const stubWithCount = (rows: unknown[]) => ({
      executeRaw: async (sql: string) => (sql.includes('pg_catalog.pg_attribute') ? [{ column_name: 'id' }] : rows),
    }) as unknown as BrainEngine;

    await expect(countMigrationFiles(stubWithCount([]))).rejects.toThrow(/unexpected files count/i);
    await expect(countMigrationFiles(stubWithCount([{ count: '' }]))).rejects.toThrow(/unexpected files count/i);
    await expect(countMigrationFiles(stubWithCount([{ count: 'NaN' }]))).rejects.toThrow(/unexpected files count/i);
  });

  test('run-scoped insert failure (connection_lost / 25P02) aborts copyMigrationFiles instead of recording a row failure', async () => {
    await resetBrains();
    await source.upsertFile({
      source_id: 'default', page_slug: null, filename: 'a.bin',
      storage_path: 'unsorted/a.bin', mime_type: null, size_bytes: 1, content_hash: 'sha256:a1', metadata: {},
    });
    const abortedTx = Object.assign(new Error('current transaction is aborted'), { code: '25P02' });
    const failingTarget = new Proxy(target, {
      get(t, prop) {
        const value = Reflect.get(t, prop, t);
        if (prop === 'executeRaw') {
          return (sql: string, params?: unknown[]) =>
            sql.startsWith('INSERT INTO files') ? Promise.reject(abortedTx) : (value as Function).call(t, sql, params);
        }
        return typeof value === 'function' ? value.bind(t) : value;
      },
    }) as BrainEngine;

    await expect(copyMigrationFiles(source, failingTarget)).rejects.toBe(abortedTx);
  });

  test('reportFileRowFailures prints a dedicated files heading and sets exit verdict 1', () => {
    const origErr = console.error;
    const errs: string[] = [];
    console.error = (...a: unknown[]) => errs.push(a.join(' '));
    let count = 0;
    try {
      _resetCliExitVerdictForTests();
      count = reportFileRowFailures(
        { copied: 2, failed: [{ id: '42', code: 'check_violation', reason: 'violates check constraint' }], table_missing: false },
        { targetEngine: 'postgres', targetUrl: 'postgresql://secret/db' },
      );
    } finally {
      console.error = origErr;
    }
    expect(count).toBe(1);
    expect(currentExitCode()).toBe(1);
    const out = errs.join('\n');
    expect(out).toContain('1 file row(s) FAILED to copy:');
    expect(out).toContain('files id 42 (check_violation): violates check constraint');
    expect(out).not.toContain('open-loop row(s) FAILED to copy');
    expect(out).not.toContain('postgresql://secret/db');
  });

  test('refuses copying files whose live guarding page loses its read guard on legacy migrate target (access_rules, access_pending_coverage, soft-deleted derived_from) while still copying live private pages whose guard survives', async () => {
    await resetBrains();
    // Set up 3 live-page guards that legacy runMigrateEngine does NOT copy to target, plus 1 live visibility:private page whose guard DOES copy.
    await source.executeRaw(
      `INSERT INTO access_policy_state (source_id)
       VALUES ('default')
       ON CONFLICT (source_id) DO NOTHING`,
    );
    await source.executeRaw(
      `INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision, covers_derived)
       VALUES ('default', 'hr-only', 'hr/', ARRAY['member:alice-example']::text[], 1, true)`,
    );
    await source.executeRaw(
      `INSERT INTO access_pending_coverage (source_id, prefix, reason)
       VALUES ('default', 'secret/', 'pending')`,
    );
    await source.putPage('hr/comp', { type: 'note', title: 'HR Comp', compiled_truth: 'pay', frontmatter: {} });
    await source.putPage('secret/plan', { type: 'note', title: 'Secret Plan', compiled_truth: 'plan', frontmatter: {} });
    await source.putPage('notes/origin-priv', { type: 'note', title: 'Origin Priv', compiled_truth: 'secret', frontmatter: { visibility: 'private' } });
    await source.putPage('notes/derived-summary', { type: 'note', title: 'Summary', compiled_truth: 'summary', frontmatter: { derived_from: 'notes/origin-priv' } });
    await source.putPage('notes/live-private', { type: 'note', title: 'Live Private', compiled_truth: 'secret', frontmatter: { visibility: 'private' } });

    const hrPage = (await source.getPage('hr/comp'))!;
    const secretPage = (await source.getPage('secret/plan'))!;
    const originPriv = (await source.getPage('notes/origin-priv'))!;
    const derivedSummary = (await source.getPage('notes/derived-summary'))!;
    const livePrivate = (await source.getPage('notes/live-private'))!;
    await source.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [originPriv.id]);

    // Simulate legacy runMigrateEngine copying ONLY live pages (no access_rules, no access_pending_coverage, no soft-deleted origin)
    await target.putPage('hr/comp', { type: 'note', title: 'HR Comp', compiled_truth: 'pay', frontmatter: {} });
    await target.putPage('secret/plan', { type: 'note', title: 'Secret Plan', compiled_truth: 'plan', frontmatter: {} });
    await target.putPage('notes/derived-summary', { type: 'note', title: 'Summary', compiled_truth: 'summary', frontmatter: { derived_from: 'notes/origin-priv' } });
    await target.putPage('notes/live-private', { type: 'note', title: 'Live Private', compiled_truth: 'secret', frontmatter: { visibility: 'private' } });

    await source.executeRaw(
      `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
       VALUES ('default', 'hr/comp', $1, 'comp.pdf', 'hr/comp/comp.pdf', 'application/pdf', 100, 'sha256:hr', '{}'::jsonb),
              ('default', 'secret/plan', $2, 'plan.pdf', 'secret/plan/plan.pdf', 'application/pdf', 100, 'sha256:sec', '{}'::jsonb),
              ('default', 'notes/derived-summary', $3, 'sum.pdf', 'notes/derived-summary/sum.pdf', 'application/pdf', 100, 'sha256:sum', '{}'::jsonb),
              ('default', 'notes/live-private', $4, 'priv.pdf', 'notes/live-private/priv.pdf', 'application/pdf', 100, 'sha256:lp', '{}'::jsonb)`,
      [hrPage.id, secretPage.id, derivedSummary.id, livePrivate.id],
    );

    const sourceRemote = await operationsByName.file_list!.handler(remoteReadCtx(source), {}) as Array<{ storage_path: string }>;
    expect(sourceRemote).toEqual([]);

    const res = await copyMigrationFiles(source, target);
    expect(res.copied).toBe(1);
    expect(res.failed).toHaveLength(3);
    expect(res.failed.map((f) => f.code)).toEqual([
      'target_read_guard_missing',
      'target_read_guard_missing',
      'target_read_guard_missing',
    ]);
    const targetRows = await target.executeRaw<{ storage_path: string }>('SELECT storage_path FROM files ORDER BY storage_path');
    expect(targetRows.map((r) => r.storage_path)).toEqual(['notes/live-private/priv.pdf']);
    const targetRemote = await operationsByName.file_list!.handler(remoteReadCtx(target), {}) as Array<{ storage_path: string }>;
    expect(targetRemote).toEqual([]);
  }, 60_000);

  test('fails closed on cross-source owner_only and life-chronicle collisions when source schema version is unreadable or < 285, and ignores other engines honor_aliases opt-out', async () => {
    await resetBrains();
    for (const eng of [source, target]) {
      await eng.executeRaw(
        `INSERT INTO sources (id, name, config)
         VALUES ('beta', 'Messages', '{"kind":"imessage"}'::jsonb),
                ('gamma', 'Gamma', '{}'::jsonb)`,
      );
    }
    await source.putPage('notes/imsg-shared', { type: 'note', title: 'Def Live', compiled_truth: 'ok', frontmatter: {} }, { sourceId: 'default' });
    await source.putPage('notes/imsg-shared', { type: 'note', title: 'Beta Imsg', compiled_truth: 'secret', frontmatter: {} }, { sourceId: 'beta' });
    await source.putPage('notes/lc-shared', { type: 'note', title: 'Def Live 2', compiled_truth: 'ok', frontmatter: {} }, { sourceId: 'default' });
    await source.putPage('notes/lc-shared', { type: 'event', title: 'Gamma Event', compiled_truth: 'secret', frontmatter: { captured_via: 'life-chronicle:1', event: { depth: 'notes/missing-origin' } } }, { sourceId: 'gamma' });
    await source.putPage('notes/alias-shared', { type: 'note', title: 'Def Live 3', compiled_truth: 'ok', frontmatter: {} }, { sourceId: 'default' });
    await source.putPage('notes/alias-shared', { type: 'note', title: 'Gamma Alias', compiled_truth: 'secret', frontmatter: { access: 'restricted' } }, { sourceId: 'gamma' });

    await target.putPage('notes/imsg-shared', { type: 'note', title: 'Def Live', compiled_truth: 'ok', frontmatter: {} }, { sourceId: 'default' });
    await target.putPage('notes/lc-shared', { type: 'note', title: 'Def Live 2', compiled_truth: 'ok', frontmatter: {} }, { sourceId: 'default' });
    await target.putPage('notes/alias-shared', { type: 'note', title: 'Def Live 3', compiled_truth: 'ok', frontmatter: {} }, { sourceId: 'default' });

    const bDel = (await source.getPage('notes/imsg-shared', { sourceId: 'beta' }))!;
    const gDel = (await source.getPage('notes/lc-shared', { sourceId: 'gamma' }))!;
    const aDel = (await source.getPage('notes/alias-shared', { sourceId: 'gamma' }))!;
    await source.executeRaw('UPDATE pages SET deleted_at = now() WHERE id IN ($1, $2, $3)', [bDel.id, gDel.id, aDel.id]);
    await source.executeRaw(
      `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
       VALUES ('default', 'notes/imsg-shared', NULL, 'i.pdf', 'notes/imsg-shared/i.pdf', 'application/pdf', 10, 'sha256:i', '{}'::jsonb),
              ('default', 'notes/lc-shared', NULL, 'l.pdf', 'notes/lc-shared/l.pdf', 'application/pdf', 10, 'sha256:l', '{}'::jsonb),
              ('default', 'notes/alias-shared', NULL, 'a.pdf', 'notes/alias-shared/a.pdf', 'application/pdf', 10, 'sha256:a', '{}'::jsonb)`,
    );

    // Poison process-wide aliasOptOutEngines via an unrelated engine opting out of visibility.honor_aliases
    const optOutStub = { getConfig: async () => 'false' } as unknown as BrainEngine;
    await readHonorAliases(optOutStub, { onError: 'fail_closed' });

    // Case 1: source.getConfig('version') fails (schemaVer genuinely undefined)
    const failingVerSource = {
      executeRaw: source.executeRaw.bind(source),
      getConfig: async (k: string) => (k === 'version' ? Promise.reject(new Error('db timeout')) : source.getConfig(k)),
    } as unknown as BrainEngine;
    const resUnknown = await copyMigrationFiles(failingVerSource, target);
    expect(resUnknown.copied).toBe(0);
    expect(resUnknown.failed).toHaveLength(3);
    expect(resUnknown.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);

    // Case 2: source reports schemaVer = 284 (< 285)
    const pre285Source = {
      executeRaw: source.executeRaw.bind(source),
      getConfig: source.getConfig.bind(source),
    } as unknown as BrainEngine;
    noteSchemaVersion(pre285Source, 284);
    const res284 = await copyMigrationFiles(pre285Source, target);
    expect(res284.copied).toBe(0);
    expect(res284.failed).toHaveLength(3);
    expect(res284.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);

    // Case 3: healthy v358 source still refuses all 3 despite optOutStub poisoning aliasOptOutEngines
    const res358 = await copyMigrationFiles(source, target);
    expect(res358.copied).toBe(0);
    expect(res358.failed).toHaveLength(3);
    expect(res358.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);
    const targetRemote = await operationsByName.file_list!.handler(remoteReadCtx(target), {}) as Array<{ storage_path: string }>;
    expect(targetRemote).toEqual([]);
  }, 60_000);

  test('fails closed on orphaned files.page_id instead of silently dropping it and passing verifyTarget', async () => {
    await resetBrains();
    await source.executeRaw('ALTER TABLE files DROP CONSTRAINT IF EXISTS files_page_id_fkey');
    try {
      await source.executeRaw(
        `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
         VALUES ('default', 'notes/orphan', 999999, 'orphan.pdf', 'notes/orphan/orphan.pdf', 'application/pdf', 42, 'sha256:orph', '{}'::jsonb)`,
      );
      expect(await countMigrationFiles(source)).toBe(1);
      const res = await copyMigrationFiles(source, target);
      expect(res.copied).toBe(0);
      expect(res.skipped).toBe(0);
      expect(res.failed).toHaveLength(1);
      expect(res.failed[0]!.code).toBe('missing_target_page');
      expect(await countMigrationFiles(target)).toBe(0);
    } finally {
      await source.executeRaw('DELETE FROM files');
      await source.executeRaw('ALTER TABLE files ADD CONSTRAINT files_page_id_fkey FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE SET NULL');
    }
  }, 60_000);

  test('verifyTarget checks real files count parity on PGLite and fails closed on mismatch or count error', async () => {
    await resetBrains();
    await target.putPage('notes/one', { type: 'note', title: 'One', compiled_truth: 'body', frontmatter: {} });
    const p = (await target.getPage('notes/one'))!;
    await target.upsertFile({
      source_id: 'default', page_slug: 'notes/one', page_id: p.id, filename: 'a.png',
      storage_path: 'default/notes/one/a.png', mime_type: 'image/png', size_bytes: 10, content_hash: 'sha256:va', metadata: {},
    });
    await target.upsertFile({
      source_id: 'default', page_slug: null, filename: 'b.bin',
      storage_path: 'unsorted/b.bin', mime_type: null, size_bytes: 20, content_hash: 'sha256:vb', metadata: {},
    });

    const failingCountProxy = new Proxy(target, {
      get(t, prop) {
        const value = Reflect.get(t, prop, t);
        if (prop === 'executeRaw') {
          return (sql: string, params?: unknown[]) =>
            sql.includes('FROM files') ? Promise.reject(new Error('files count failed')) : (value as Function).call(t, sql, params);
        }
        return typeof value === 'function' ? value.bind(t) : value;
      },
    }) as BrainEngine;

    const origLog = console.log;
    const origWarn = console.warn;
    const logs: string[] = [];
    const warns: string[] = [];
    console.log = (...a: unknown[]) => logs.push(a.join(' '));
    console.warn = (...a: unknown[]) => warns.push(a.join(' '));
    try {
      expect(await verifyTarget(target, 1, 0, 2)).toBe(true);
      expect(logs.join('\n')).toContain('ok  files: 2 (matches source)');
      expect(await verifyTarget(target, 1, 0, 3)).toBe(false);
      expect(warns.join('\n')).toContain('WARN files: 2 (source had 3)');
      expect(await verifyTarget(failingCountProxy, 1, 0, 2)).toBe(false);
      expect(warns.join('\n')).toContain('WARN files: could not count (files count failed)');
    } finally {
      console.log = origLog;
      console.warn = origWarn;
    }
  }, 60_000);

  test('p5/targeted#1: refuses files whose surviving visibility:private or broader readable_by masks dropped mandatory access guards (access_rules, access_pending_coverage, soft-deleted cross-source readable_by)', async () => {
    await resetBrains();
    for (const eng of [source, target]) {
      await eng.executeRaw("INSERT INTO sources (id, name, config) VALUES ('other', 'Other', '{}'::jsonb)");
    }
    await source.executeRaw("INSERT INTO access_policy_state (source_id) VALUES ('default') ON CONFLICT (source_id) DO NOTHING");
    await source.executeRaw(
      "INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision, covers_derived) VALUES ('default', 'hr-alice', 'hr/', ARRAY['member:alice-example']::text[], 1, true)",
    );
    await source.executeRaw(
      "INSERT INTO access_pending_coverage (source_id, prefix, reason) VALUES ('default', 'pending/', 'pending')",
    );

    // 1) visibility:private + unmigrated access_rules
    await source.putPage('hr/comp', { type: 'note', title: 'HR Comp', compiled_truth: 'pay', frontmatter: { visibility: 'private' } });
    // 2) broader readable_by [alice, bob] + narrower unmigrated access_rules [alice]
    await source.putPage('hr/review', { type: 'note', title: 'HR Review', compiled_truth: 'rev', frontmatter: { readable_by: ['member:alice-example', 'member:bob-example'] } });
    // 3) visibility:private + unmigrated access_pending_coverage
    await source.putPage('pending/priv', { type: 'note', title: 'Pending Priv', compiled_truth: 'p', frontmatter: { visibility: 'private' } });
    // 4) live visibility:private colliding by slug with soft-deleted cross-source readable_by
    await source.putPage('shared/col', { type: 'note', title: 'Live Priv', compiled_truth: 'a', frontmatter: { visibility: 'private' } }, { sourceId: 'default' });
    await source.putPage('shared/col', { type: 'note', title: 'Del Readers', compiled_truth: 'b', frontmatter: { readable_by: ['member:alice-example'] } }, { sourceId: 'other' });

    const pComp = (await source.getPage('hr/comp'))!;
    const pRev = (await source.getPage('hr/review'))!;
    const pPend = (await source.getPage('pending/priv'))!;
    const pColLive = (await source.getPage('shared/col', { sourceId: 'default' }))!;
    const pColDel = (await source.getPage('shared/col', { sourceId: 'other' }))!;
    await source.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [pColDel.id]);

    // Target has only migrated live pages (no access_rules, no access_pending_coverage, no soft-deleted other/shared/col)
    await target.putPage('hr/comp', { type: 'note', title: 'HR Comp', compiled_truth: 'pay', frontmatter: { visibility: 'private' } });
    await target.putPage('hr/review', { type: 'note', title: 'HR Review', compiled_truth: 'rev', frontmatter: { readable_by: ['member:alice-example', 'member:bob-example'] } });
    await target.putPage('pending/priv', { type: 'note', title: 'Pending Priv', compiled_truth: 'p', frontmatter: { visibility: 'private' } });
    await target.putPage('shared/col', { type: 'note', title: 'Live Priv', compiled_truth: 'a', frontmatter: { visibility: 'private' } }, { sourceId: 'default' });

    await source.executeRaw(
      `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
       VALUES ('default', 'hr/comp', $1, 'sal.pdf', 'hr/comp/sal.pdf', 'application/pdf', 10, 'sha256:p5a', '{}'::jsonb),
              ('default', 'hr/review', $2, 'rev.pdf', 'hr/review/rev.pdf', 'application/pdf', 10, 'sha256:p5b', '{}'::jsonb),
              ('default', 'pending/priv', $3, 'pend.pdf', 'pending/priv/pend.pdf', 'application/pdf', 10, 'sha256:p5c', '{}'::jsonb),
              ('default', 'shared/col', $4, 'col.pdf', 'shared/col/col.pdf', 'application/pdf', 10, 'sha256:p5d', '{}'::jsonb)`,
      [pComp.id, pRev.id, pPend.id, pColLive.id],
    );

    const bobAccess = {
      identity: ['member:bob-example'],
      privateReadableSources: ['default'],
      hidePrivate: true,
      restricted: true,
      owner: false,
      liveFolderCoverage: true,
    };
    const srcBob = await withCallerAccess(bobAccess, () =>
      operationsByName.file_list!.handler(remoteReadCtx(source), {}) as Promise<Array<{ storage_path: string }>>,
    );
    expect(srcBob).toEqual([]);

    const res = await copyMigrationFiles(source, target);
    expect(res.copied).toBe(0);
    expect(res.failed).toHaveLength(4);
    expect(res.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);

    const tgtBob = await withCallerAccess(bobAccess, () =>
      operationsByName.file_list!.handler(remoteReadCtx(target), {}) as Promise<Array<{ storage_path: string }>>,
    );
    expect(tgtBob).toEqual([]);
  }, 60_000);

  test('p5/targeted#2: visibility.honor_aliases=false never mutates global honorAliasEngines, blocks chronicle event bypasses, and copies public + guarded aliased pages on attempt 1 and retry', async () => {
    await resetBrains();
    await source.setConfig('visibility.honor_aliases', 'false');
    await source.executeRaw("INSERT INTO access_policy_state (source_id) VALUES ('default') ON CONFLICT (source_id) DO NOTHING");
    await source.executeRaw(
      "INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision, covers_derived) VALUES ('default', 'ev-only', 'events/ruled/', ARRAY['member:alice-example']::text[], 1, true)",
    );

    await source.putPage('meetings/m1', { type: 'note', title: 'M1', compiled_truth: 'ok', frontmatter: { access: 'restricted' } });
    await source.putPage('notes/priv-orig', { type: 'note', title: 'Priv Orig', compiled_truth: 'secret', frontmatter: { visibility: 'private' } });
    const privOrig = (await source.getPage('notes/priv-orig'))!;
    await source.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [privOrig.id]);

    // 1) Life Chronicle event with access_rules + aliased origin (unaliased event)
    await source.putPage('events/ruled/e1', {
      type: 'event', title: 'E1', compiled_truth: 'ev',
      frontmatter: { visibility: 'world', captured_via: 'life-chronicle:1', event: { depth: 'meetings/m1' } },
    });
    // 2) Life Chronicle event with soft-deleted derived_from + aliased origin
    await source.putPage('events/e2', {
      type: 'event', title: 'E2', compiled_truth: 'ev2',
      frontmatter: { visibility: 'world', captured_via: 'life-chronicle:1', event: { depth: 'meetings/m1' }, derived_from: 'notes/priv-orig' },
    });
    // 3) Public aliased page (no visibility) — world-readable under honor_aliases=false
    await source.putPage('notes/public-aliased', {
      type: 'note', title: 'Pub Alias', compiled_truth: 'pub', frontmatter: { access: 'restricted' },
    });
    // 4) Guarded aliased page (access:restricted + readable_by) — guarded by readable_by on both engines
    await source.putPage('notes/guarded-aliased', {
      type: 'note', title: 'Guard Alias', compiled_truth: 'sec',
      frontmatter: { access: 'restricted', readable_by: ['member:alice-example'] },
    });

    const pE1 = (await source.getPage('events/ruled/e1'))!;
    const pE2 = (await source.getPage('events/e2'))!;
    const pPub = (await source.getPage('notes/public-aliased'))!;
    const pGuard = (await source.getPage('notes/guarded-aliased'))!;

    // Mirror live pages to FRESH target (before copyMigrationConfig sets visibility.honor_aliases='false' on target)
    await target.putPage('meetings/m1', { type: 'note', title: 'M1', compiled_truth: 'ok', frontmatter: { access: 'restricted' } });
    await target.putPage('events/ruled/e1', {
      type: 'event', title: 'E1', compiled_truth: 'ev',
      frontmatter: { visibility: 'world', captured_via: 'life-chronicle:1', event: { depth: 'meetings/m1' } },
    });
    await target.putPage('events/e2', {
      type: 'event', title: 'E2', compiled_truth: 'ev2',
      frontmatter: { visibility: 'world', captured_via: 'life-chronicle:1', event: { depth: 'meetings/m1' }, derived_from: 'notes/priv-orig' },
    });
    await target.putPage('notes/public-aliased', {
      type: 'note', title: 'Pub Alias', compiled_truth: 'pub', frontmatter: { access: 'restricted' },
    });
    await target.putPage('notes/guarded-aliased', {
      type: 'note', title: 'Guard Alias', compiled_truth: 'sec',
      frontmatter: { access: 'restricted', readable_by: ['member:alice-example'] },
    });

    await source.executeRaw(
      `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
       VALUES ('default', 'events/ruled/e1', $1, 'rec1.mp3', 'events/ruled/e1/rec1.mp3', 'audio/mpeg', 10, 'sha256:e1', '{}'::jsonb),
              ('default', 'events/e2', $2, 'rec2.mp3', 'events/e2/rec2.mp3', 'audio/mpeg', 10, 'sha256:e2', '{}'::jsonb),
              ('default', 'notes/public-aliased', $3, 'pub.pdf', 'notes/public-aliased/pub.pdf', 'application/pdf', 10, 'sha256:pa', '{}'::jsonb),
              ('default', 'notes/guarded-aliased', $4, 'guard.pdf', 'notes/guarded-aliased/guard.pdf', 'application/pdf', 10, 'sha256:ga', '{}'::jsonb)`,
      [pE1.id, pE2.id, pPub.id, pGuard.id],
    );

    expect(__aliasPolicyEngineCountForTests()).toBe(0);

    // Attempt 1 (fresh target without visibility.honor_aliases yet)
    const res1 = await copyMigrationFiles(source, target);
    expect(__aliasPolicyEngineCountForTests()).toBe(0);
    expect(res1.copied).toBe(2);
    expect(res1.failed).toHaveLength(2);
    expect(res1.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);
    const copied1 = await target.executeRaw<{ storage_path: string }>('SELECT storage_path FROM files ORDER BY storage_path');
    expect(copied1.map((r) => r.storage_path)).toEqual(['notes/guarded-aliased/guard.pdf', 'notes/public-aliased/pub.pdf']);

    // Simulate copyMigrationConfig copying visibility.honor_aliases='false' to target, then retry copyMigrationFiles
    await target.setConfig('visibility.honor_aliases', 'false');
    const res2 = await copyMigrationFiles(source, target);
    expect(__aliasPolicyEngineCountForTests()).toBe(0);
    expect(res2.copied).toBe(2);
    expect(res2.failed).toHaveLength(2);
    expect(res2.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);
    const copied2 = await target.executeRaw<{ storage_path: string }>('SELECT storage_path FROM files ORDER BY storage_path');
    expect(copied2.map((r) => r.storage_path)).toEqual(['notes/guarded-aliased/guard.pdf', 'notes/public-aliased/pub.pdf']);

    // Verify unprivileged remote file_list on target only sees the public aliased file (never events/e1, events/e2, or guarded-aliased)
    const tgtRemote = await operationsByName.file_list!.handler(remoteReadCtx(target), {}) as Array<{ storage_path: string }>;
    expect(tgtRemote.map((r) => r.storage_path)).toEqual(['notes/public-aliased/pub.pdf']);
  }, 60_000);

  test('p5/specialist-batched#4: fails closed on target honor_aliases opt-out, target search.remote_private_pages=visible, target schemaVer < 285/unreadable, and covers pre-v283 pages schema', async () => {
    await resetBrains();
    await source.putPage('notes/aliased-readers', {
      type: 'note', title: 'Aliased Readers', compiled_truth: 'sec',
      frontmatter: { access: 'restricted', readable_by: ['member:alice-example'] },
    });
    await source.putPage('notes/plain-priv', {
      type: 'note', title: 'Plain Priv', compiled_truth: 'sec',
      frontmatter: { visibility: 'private' },
    });
    const pAliased = (await source.getPage('notes/aliased-readers'))!;
    const pPriv = (await source.getPage('notes/plain-priv'))!;
    await target.putPage('notes/aliased-readers', {
      type: 'note', title: 'Aliased Readers', compiled_truth: 'sec',
      frontmatter: { access: 'restricted', readable_by: ['member:alice-example'] },
    });
    await target.putPage('notes/plain-priv', {
      type: 'note', title: 'Plain Priv', compiled_truth: 'sec',
      frontmatter: { visibility: 'private' },
    });
    await source.executeRaw(
      `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
       VALUES ('default', 'notes/aliased-readers', $1, 'ar.pdf', 'notes/aliased-readers/ar.pdf', 'application/pdf', 10, 'sha256:ar', '{}'::jsonb),
              ('default', 'notes/plain-priv', $2, 'pp.pdf', 'notes/plain-priv/pp.pdf', 'application/pdf', 10, 'sha256:pp', '{}'::jsonb)`,
      [pAliased.id, pPriv.id],
    );

    // Case 1: sourceHonor=true, target explicitly opts out of visibility.honor_aliases
    await target.setConfig('visibility.honor_aliases', 'false');
    const resTargetOptOut = await copyMigrationFiles(source, target);
    expect(resTargetOptOut.copied).toBe(1);
    expect(resTargetOptOut.failed).toHaveLength(1);
    expect(resTargetOptOut.failed[0]!.code).toBe('target_read_guard_missing');
    await target.executeRaw("DELETE FROM config WHERE key = 'visibility.honor_aliases'");

    // Case 2: source enforces privacy, target has search.remote_private_pages='visible'
    await target.setConfig('search.remote_private_pages', 'visible');
    const resTargetRelax = await copyMigrationFiles(source, target);
    expect(resTargetRelax.copied).toBe(0);
    expect(resTargetRelax.failed).toHaveLength(2);
    expect(resTargetRelax.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);
    expect(resTargetRelax.failed.every((f) => f.reason.includes("the target's setting search.remote_private_pages differs from the source"))).toBe(true);
    await target.executeRaw("DELETE FROM config WHERE key = 'search.remote_private_pages'");

    // Case 3: target schema version < 285
    const pre285Target = {
      executeRaw: target.executeRaw.bind(target),
      getConfig: target.getConfig.bind(target),
    } as unknown as BrainEngine;
    noteSchemaVersion(pre285Target, 284);
    const resTarget284 = await copyMigrationFiles(source, pre285Target);
    expect(resTarget284.copied).toBe(0);
    expect(resTarget284.failed).toHaveLength(2);
    expect(resTarget284.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);

    // Case 4: target schema version unreadable
    const unreadableVerTarget = {
      executeRaw: target.executeRaw.bind(target),
      getConfig: async (k: string) => (k === 'version' ? Promise.reject(new Error('timeout')) : target.getConfig(k)),
    } as unknown as BrainEngine;
    const resTargetUnreadable = await copyMigrationFiles(source, unreadableVerTarget);
    expect(resTargetUnreadable.copied).toBe(0);
    expect(resTargetUnreadable.failed).toHaveLength(2);
    expect(resTargetUnreadable.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);

    // Case 5: shadowed pre-v283 pages schema lacking page_readers and folder_rule_ids
    await source.executeRaw('CREATE SCHEMA IF NOT EXISTS pre283_src');
    try {
      await source.executeRaw('SET search_path TO pre283_src, public');
      await source.executeRaw(`CREATE TABLE pre283_src.pages (
        id SERIAL PRIMARY KEY,
        slug TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'note',
        source_id TEXT NOT NULL DEFAULT 'default',
        frontmatter JSONB NOT NULL DEFAULT '{}'::jsonb,
        deleted_at TIMESTAMPTZ
      )`);
      await source.executeRaw(`CREATE TABLE pre283_src.files (
        id SERIAL PRIMARY KEY,
        source_id TEXT NOT NULL DEFAULT 'default',
        page_slug TEXT,
        page_id INTEGER,
        filename TEXT NOT NULL,
        storage_path TEXT NOT NULL,
        mime_type TEXT,
        size_bytes BIGINT,
        content_hash TEXT,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ DEFAULT now()
      )`);
      await source.executeRaw(`INSERT INTO pre283_src.pages (id, slug, type, source_id, frontmatter) VALUES (1, 'notes/plain-priv', 'note', 'default', '{"visibility":"private"}'::jsonb)`);
      await source.executeRaw(`INSERT INTO pre283_src.pages (id, slug, type, source_id, frontmatter, deleted_at) VALUES (2, 'notes/col', 'note', 'other', '{"visibility":"private"}'::jsonb, now())`);
      await source.executeRaw("INSERT INTO pre283_src.pages (id, slug, type, source_id, frontmatter) VALUES (3, 'notes/col', 'note', 'default', '{}'::jsonb)");
      await source.executeRaw(
        `INSERT INTO pre283_src.files (source_id, page_slug, page_id, filename, storage_path, size_bytes, content_hash, metadata)
         VALUES ('default', 'notes/plain-priv', 1, 'ok.pdf', 'notes/plain-priv/ok.pdf', 10, 'sha256:pre1', '{}'::jsonb),
                ('default', 'notes/col', 3, 'bad.pdf', 'notes/col/bad.pdf', 10, 'sha256:pre2', '{}'::jsonb)`,
      );
      await target.putPage('notes/col', { type: 'note', title: 'Col', compiled_truth: 'ok', frontmatter: {} });

      const pre281Source = {
        executeRaw: source.executeRaw.bind(source),
        getConfig: async (k: string) => (k === 'version' ? '281' : source.getConfig(k)),
      } as unknown as BrainEngine;
      const resPre283 = await copyMigrationFiles(pre281Source, target);
      expect(resPre283.copied).toBe(0);
      expect(resPre283.failed).toHaveLength(2);
      expect(resPre283.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);
    } finally {
      await source.executeRaw('SET search_path TO public');
      await source.executeRaw('DROP SCHEMA IF EXISTS pre283_src CASCADE');
    }
  }, 60_000);

  test('p5/red-team#1: buildSourceFilesQuery scopes CTEs to files-referenced pages and passes jitOff: true on source executeRaw', async () => {
    await resetBrains();
    await source.executeRaw(
      `INSERT INTO pages (slug, type, title, compiled_truth, source_id, frontmatter)
       SELECT $1 || g, (ARRAY[$2,$3,$4,$5])[1 + (g % 4)], $6 || g, $7, $8, $9::jsonb
         FROM generate_series(1, 300) g`,
      ['bulk/unref-', 'note', 'atom', 'concept', 'event', 'Unref ', 'body', 'default', '{}'],
    );
    await source.putPage('notes/referenced', { type: 'note', title: 'Ref', compiled_truth: 'ok', frontmatter: { visibility: 'private' } });
    const refPage = (await source.getPage('notes/referenced'))!;
    await target.putPage('notes/referenced', { type: 'note', title: 'Ref', compiled_truth: 'ok', frontmatter: { visibility: 'private' } });
    await source.executeRaw(
      `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, size_bytes, content_hash, metadata)
       VALUES ('default', 'notes/referenced', $1, 'ref.pdf', 'notes/referenced/ref.pdf', 10, 'sha256:ref', '{}'::jsonb)`,
      [refPage.id],
    );

    let capturedSql = '';
    let capturedJitOff = false;
    const spySource = new Proxy(source, {
      get(t, prop) {
        const value = Reflect.get(t, prop, t);
        if (prop === 'executeRaw') {
          return (sql: string, params?: unknown[], opts?: { jitOff?: boolean }) => {
            if (sql.includes('__has_unmigrated_guard')) {
              capturedSql = sql;
              capturedJitOff = opts?.jitOff === true;
            }
            return (value as Function).call(t, sql, params, opts);
          };
        }
        return typeof value === 'function' ? value.bind(t) : value;
      },
    }) as BrainEngine;

    const res = await copyMigrationFiles(spySource, target);
    expect(res.copied).toBe(1);
    expect(res.failed).toEqual([]);
    expect(capturedJitOff).toBe(true);
    expect(capturedSql).toContain('WITH file_refs AS');
    expect(capturedSql).toContain('matched_pages AS');

    const explainRows = await source.executeRaw<{ 'QUERY PLAN': string }>(`EXPLAIN (ANALYZE, FORMAT TEXT) ${capturedSql}`);
    const planText = explainRows.map((r) => r['QUERY PLAN']).join('\n');
    // matched_pages must contain only the 1 referenced page, never scanning/evaluating all 300 unreferenced pages inside page_guards
    expect(planText).not.toMatch(/Rows Removed by Filter: (?:[2-9]\d\d|\d{4,})/);
  }, 60_000);

  test('p6/specialist-batched#1 + p6/targeted#2: preserves labelledOnly deny across unbound soft-deleted collisions and bound files with missing live unlabelled siblings', async () => {
    await resetBrains();
    await source.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('other', 'Other', '{}'::jsonb)`);
    await target.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('other', 'Other', '{}'::jsonb)`);

    // Case A: unbound file (page_id=NULL, page_slug='notes/soft-col') + cross-source soft-deleted public page + ZERO live pages
    await source.putPage('notes/soft-col', { type: 'note', title: 'Soft Public', compiled_truth: 'ok', frontmatter: {} }, { sourceId: 'other' });
    await source.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = 'other' AND slug = 'notes/soft-col'`);
    await source.executeRaw(
      `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, size_bytes, content_hash, metadata)
       VALUES ('default', 'notes/soft-col', NULL, 'unbound.pdf', 'notes/soft-col/unbound.pdf', 10, 'sha256:p6a', '{}'::jsonb)`,
    );

    // Case B: bound file on live labelled default/notes/sibling-col (copied to target) + live UNLABELLED other/notes/sibling-col (MISSING on target)
    await source.putPage('notes/sibling-col', { type: 'note', title: 'Labelled', compiled_truth: 'ok', frontmatter: { readable_by: ['alice-example'] } });
    await source.putPage('notes/sibling-col', { type: 'note', title: 'Unlabelled Sibling', compiled_truth: 'ok', frontmatter: {} }, { sourceId: 'other' });
    const labelledPage = (await source.getPage('notes/sibling-col'))!;
    await target.putPage('notes/sibling-col', { type: 'note', title: 'Labelled', compiled_truth: 'ok', frontmatter: { readable_by: ['alice-example'] } });
    await source.executeRaw(
      `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, size_bytes, content_hash, metadata)
       VALUES ('default', 'notes/sibling-col', $1, 'bound.pdf', 'notes/sibling-col/bound.pdf', 10, 'sha256:p6b', '{}'::jsonb)`,
      [labelledPage.id],
    );

    // Positive control: bound file on live UNLABELLED default/notes/unlabelled-ok + soft-deleted public other/notes/unlabelled-ok
    await source.putPage('notes/unlabelled-ok', { type: 'note', title: 'Live Unlabelled', compiled_truth: 'ok', frontmatter: {} });
    await source.putPage('notes/unlabelled-ok', { type: 'note', title: 'Soft Sibling', compiled_truth: 'ok', frontmatter: {} }, { sourceId: 'other' });
    await source.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = 'other' AND slug = 'notes/unlabelled-ok'`);
    const liveUnlabelled = (await source.getPage('notes/unlabelled-ok'))!;
    await target.putPage('notes/unlabelled-ok', { type: 'note', title: 'Live Unlabelled', compiled_truth: 'ok', frontmatter: {} });
    await source.executeRaw(
      `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, size_bytes, content_hash, metadata)
       VALUES ('default', 'notes/unlabelled-ok', $1, 'ok.pdf', 'notes/unlabelled-ok/ok.pdf', 10, 'sha256:p6c', '{}'::jsonb)`,
      [liveUnlabelled.id],
    );

    const labelledAccess = {
      identity: ['member:alice-example', 'alice-example'],
      hidePrivate: true,
      privateReadableSources: [],
      restricted: true,
      owner: false,
      labelledOnly: true,
      liveFolderCoverage: true,
    };
    const srcVisible = await withCallerAccess(labelledAccess, () =>
      operationsByName.file_list!.handler(remoteReadCtx(source), {}),
    ) as Array<{ storage_path: string }>;
    expect(srcVisible).toEqual([]);

    const res = await copyMigrationFiles(source, target);
    expect(res.copied).toBe(1);
    expect(res.failed).toHaveLength(2);
    expect(res.failed.map((f) => f.code).sort()).toEqual(['missing_target_page', 'target_read_guard_missing']);

    const tgtRows = await target.executeRaw<{ storage_path: string }>('SELECT storage_path FROM files ORDER BY storage_path');
    expect(tgtRows.map((r) => r.storage_path)).toEqual(['notes/unlabelled-ok/ok.pdf']);

    const tgtVisible = await withCallerAccess(labelledAccess, () =>
      operationsByName.file_list!.handler(remoteReadCtx(target), {}),
    ) as Array<{ storage_path: string }>;
    expect(tgtVisible).toEqual([]);
  }, 60_000);

  test('p6/specialist-batched#2 + p6/targeted#1: GBRAIN_REMOTE_PRIVATE_PAGES=1 env hatch never bypasses target search.remote_private_pages=visible refusal', async () => {
    await resetBrains();
    await source.putPage('notes/env-priv', { type: 'note', title: 'Priv', compiled_truth: 'secret', frontmatter: { visibility: 'private' } });
    const privPage = (await source.getPage('notes/env-priv'))!;
    await target.putPage('notes/env-priv', { type: 'note', title: 'Priv', compiled_truth: 'secret', frontmatter: { visibility: 'private' } });
    await source.executeRaw(
      `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, size_bytes, content_hash, metadata)
       VALUES ('default', 'notes/env-priv', $1, 'priv.pdf', 'notes/env-priv/priv.pdf', 10, 'sha256:env1', '{}'::jsonb)`,
      [privPage.id],
    );
    await target.setConfig('search.remote_private_pages', 'visible');

    await withEnv({ GBRAIN_REMOTE_PRIVATE_PAGES: '1' }, async () => {
      const res = await copyMigrationFiles(source, target);
      expect(res.copied).toBe(0);
      expect(res.failed).toHaveLength(1);
      expect(res.failed[0]!.code).toBe('target_read_guard_missing');
    });

    __resetPrivateVisibilityCacheForTests();
    const tgtVisible = await operationsByName.file_list!.handler(remoteReadCtx(target), {}) as Array<{ storage_path: string }>;
    expect(tgtVisible).toEqual([]);
  }, 60_000);

  test('p6/specialist-batched#3 + p6/targeted#3: refuses owner_only, visibility:private, and pinned_question files when target carries stale access.owner_member or mismatched policy config', async () => {
    await resetBrains();
    await source.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('imessage', 'iMessage', '{"kind":"imessage"}'::jsonb)`);
    await target.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('imessage', 'iMessage', '{"kind":"imessage"}'::jsonb)`);

    await source.putPage('messages/im-1', { type: 'note', title: 'DM', compiled_truth: 'dm', frontmatter: {} }, { sourceId: 'imessage' });
    await source.putPage('notes/priv-1', { type: 'note', title: 'Priv', compiled_truth: 'p', frontmatter: { visibility: 'private' } });
    await source.putPage('notes/pin-1', { type: 'note', title: 'Pin', compiled_truth: 'q', frontmatter: { pinned_question: 'secret?' } });
    const imPage = (await source.getPage('messages/im-1', { sourceId: 'imessage' }))!;
    const privPage = (await source.getPage('notes/priv-1'))!;
    const pinPage = (await source.getPage('notes/pin-1'))!;

    await target.putPage('messages/im-1', { type: 'note', title: 'DM', compiled_truth: 'dm', frontmatter: {} }, { sourceId: 'imessage' });
    await target.putPage('notes/priv-1', { type: 'note', title: 'Priv', compiled_truth: 'p', frontmatter: { visibility: 'private' } });
    await target.putPage('notes/pin-1', { type: 'note', title: 'Pin', compiled_truth: 'q', frontmatter: { pinned_question: 'secret?' } });

    await source.executeRaw(
      `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, size_bytes, content_hash, metadata)
       VALUES ('imessage', 'messages/im-1', $1, 'dm.pdf', 'messages/im-1/dm.pdf', 10, 'sha256:om1', '{}'::jsonb),
              ('default', 'notes/priv-1', $2, 'priv.pdf', 'notes/priv-1/priv.pdf', 10, 'sha256:om2', '{}'::jsonb),
              ('default', 'notes/pin-1', $3, 'pin.pdf', 'notes/pin-1/pin.pdf', 10, 'sha256:om3', '{}'::jsonb)`,
      [imPage.id, privPage.id, pinPage.id],
    );

    // Case 1: target has stale access.owner_member absent on source
    await target.setConfig('access.owner_member', 'alice-example');
    const resStaleOwner = await copyMigrationFiles(source, target);
    expect(resStaleOwner.copied).toBe(0);
    expect(resStaleOwner.failed).toHaveLength(3);
    expect(resStaleOwner.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);

    // Case 2: source has a different access.owner_member than target
    await source.setConfig('access.owner_member', 'bob-example');
    const resDiffOwner = await copyMigrationFiles(source, target);
    expect(resDiffOwner.copied).toBe(0);
    expect(resDiffOwner.failed).toHaveLength(3);
    expect(resDiffOwner.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);

    // Case 3: fresh target without access.* rows copies cleanly even when source has access.owner_member
    await target.executeRaw("DELETE FROM config WHERE key = 'access.owner_member'");
    const resFreshTarget = await copyMigrationFiles(source, target);
    expect(resFreshTarget.copied).toBe(3);
    expect(resFreshTarget.failed).toEqual([]);
  }, 60_000);

  test('p6/red-team#1: un-upgraded v282 source (page_readers present, folder_rule_ids absent, version=282) fails closed on derived origin-restricted and unrepaired page_readers files', async () => {
    await resetBrains();
    // Seed soft-deleted origin with readable_by, live derived visibility:private atom, and live unrepaired readable_by page
    await v282Source.putPage('notes/origin-src', { type: 'note', title: 'Origin', compiled_truth: 'orig', frontmatter: { readable_by: ['bob-example'] } });
    await v282Source.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = 'notes/origin-src'`);
    await v282Source.putPage('atoms/derived-atom', {
      type: 'atom',
      title: 'Derived',
      compiled_truth: 'derived',
      frontmatter: { visibility: 'private', derived_from: ['notes/origin-src'] },
    });
    await v282Source.putPage('notes/unrepaired-readers', {
      type: 'note',
      title: 'Unrepaired',
      compiled_truth: 'unrepaired',
      frontmatter: { readable_by: ['alice-example'] },
    });
    // Simulate unrepaired v282 row (readable_by present in frontmatter while page_readers is NULL) + drop folder_rule_ids + set version=282
    await v282Source.executeRaw(`ALTER TABLE pages DISABLE TRIGGER ALL`);
    await v282Source.executeRaw(`UPDATE pages SET page_readers = NULL WHERE slug = 'notes/unrepaired-readers'`);
    await v282Source.executeRaw(`ALTER TABLE pages ENABLE TRIGGER ALL`);
    await v282Source.executeRaw(`ALTER TABLE pages DROP COLUMN folder_rule_ids CASCADE`);
    await v282Source.executeRaw(`UPDATE config SET value = '282' WHERE key = 'version'`);

    const atomPage = (await v282Source.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'atoms/derived-atom'`))[0]!;
    const unrepPage = (await v282Source.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'notes/unrepaired-readers'`))[0]!;
    await v282Source.executeRaw(
      `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, size_bytes, content_hash, metadata)
       VALUES ('default', 'atoms/derived-atom', $1, 'atom.pdf', 'atoms/derived-atom/atom.pdf', 10, 'sha256:v282a', '{}'::jsonb),
              ('default', 'notes/unrepaired-readers', $2, 'doc.pdf', 'notes/unrepaired-readers/doc.pdf', 10, 'sha256:v282b', '{}'::jsonb)`,
      [atomPage.id, unrepPage.id],
    );

    // Copy live pages onto v358 target (without the soft-deleted origin; target trigger populates page_readers on unrepaired-readers)
    await target.putPage('atoms/derived-atom', {
      type: 'atom',
      title: 'Derived',
      compiled_truth: 'derived',
      frontmatter: { visibility: 'private', derived_from: ['notes/origin-src'] },
    });
    await target.putPage('notes/unrepaired-readers', {
      type: 'note',
      title: 'Unrepaired',
      compiled_truth: 'unrepaired',
      frontmatter: { readable_by: ['alice-example'] },
    });

    const res = await copyMigrationFiles(v282Source, target);
    expect(res.copied).toBe(0);
    expect(res.failed).toHaveLength(2);
    expect(res.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);

    const tgtRows = await target.executeRaw<{ storage_path: string }>('SELECT storage_path FROM files');
    expect(tgtRows).toEqual([]);
  }, 60_000);

  test('p7/specialist-batched#1 + p7/red-team#1: pre-v282 readable_by and ordinary concept/event/world-atom pages copy onto v358 target despite trigger-stamped access.restrictions_present=1, while soft-deleted private origins still refuse', async () => {
    await resetBrains();
    await source.executeRaw('CREATE SCHEMA IF NOT EXISTS pre282_p7');
    try {
      await source.executeRaw('SET search_path TO pre282_p7, public');
      await source.executeRaw(`CREATE TABLE pre282_p7.pages (
        id SERIAL PRIMARY KEY,
        slug TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'note',
        source_id TEXT NOT NULL DEFAULT 'default',
        frontmatter JSONB NOT NULL DEFAULT '{}'::jsonb,
        deleted_at TIMESTAMPTZ
      )`);
      await source.executeRaw(`CREATE TABLE pre282_p7.files (
        id SERIAL PRIMARY KEY,
        source_id TEXT NOT NULL DEFAULT 'default',
        page_slug TEXT,
        page_id INTEGER,
        filename TEXT NOT NULL,
        storage_path TEXT NOT NULL,
        mime_type TEXT,
        size_bytes BIGINT,
        content_hash TEXT,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ DEFAULT now()
      )`);
      await source.executeRaw(`CREATE TABLE pre282_p7.config (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
      await source.executeRaw(`INSERT INTO pre282_p7.config (key, value) VALUES ('version', '250')`);
      await source.executeRaw(`INSERT INTO pre282_p7.pages (id, slug, type, source_id, frontmatter, deleted_at) VALUES
        (1, 'notes/rb-pre282', 'note', 'default', '{"readable_by":["alice-example"]}'::jsonb, NULL),
        (2, 'concepts/acme-example', 'concept', 'default', '{}'::jsonb, NULL),
        (3, 'events/launch', 'event', 'default', '{}'::jsonb, NULL),
        (4, 'atoms/world-atom', 'atom', 'default', '{"visibility":"world"}'::jsonb, NULL),
        (5, 'notes/live-priv-orig', 'note', 'default', '{"visibility":"private"}'::jsonb, NULL),
        (6, 'notes/derived-live', 'note', 'default', '{"visibility":"world","derived_from":["notes/live-priv-orig"]}'::jsonb, NULL),
        (7, 'notes/del-priv-orig', 'note', 'default', '{"visibility":"private"}'::jsonb, now()),
        (8, 'notes/derived-del', 'note', 'default', '{"visibility":"world","derived_from":["notes/del-priv-orig"]}'::jsonb, NULL)`);
      await source.executeRaw(`INSERT INTO pre282_p7.files (source_id, page_slug, page_id, filename, storage_path, size_bytes, content_hash, metadata) VALUES
        ('default', 'notes/rb-pre282', 1, 'rb.pdf', 'notes/rb-pre282/rb.pdf', 10, 'sha256:p7a', '{}'::jsonb),
        ('default', 'concepts/acme-example', 2, 'concept.pdf', 'concepts/acme-example/concept.pdf', 10, 'sha256:p7b', '{}'::jsonb),
        ('default', 'events/launch', 3, 'event.pdf', 'events/launch/event.pdf', 10, 'sha256:p7c', '{}'::jsonb),
        ('default', 'atoms/world-atom', 4, 'atom.pdf', 'atoms/world-atom/atom.pdf', 10, 'sha256:p7d', '{}'::jsonb),
        ('default', 'notes/derived-live', 6, 'dl.pdf', 'notes/derived-live/dl.pdf', 10, 'sha256:p7e', '{}'::jsonb),
        ('default', 'notes/derived-del', 8, 'dd.pdf', 'notes/derived-del/dd.pdf', 10, 'sha256:p7f', '{}'::jsonb)`);

      // Copy live pages to v358 target; inserting readable_by fires target's pages_access_mark_restricted trigger (stamps access.restrictions_present='1')
      await target.putPage('notes/rb-pre282', { type: 'note', title: 'RB', compiled_truth: 'rb', frontmatter: { readable_by: ['alice-example'] } });
      await target.putPage('concepts/acme-example', { type: 'concept', title: 'Acme', compiled_truth: 'ok', frontmatter: {} });
      await target.putPage('events/launch', { type: 'event', title: 'Launch', compiled_truth: 'ok', frontmatter: {} });
      await target.putPage('atoms/world-atom', { type: 'atom', title: 'Atom', compiled_truth: 'ok', frontmatter: { visibility: 'world' } });
      await target.putPage('notes/live-priv-orig', { type: 'note', title: 'Orig', compiled_truth: 'p', frontmatter: { visibility: 'private' } });
      await target.putPage('notes/derived-live', { type: 'note', title: 'DL', compiled_truth: 'ok', frontmatter: { visibility: 'world', derived_from: ['notes/live-priv-orig'] } });
      await target.putPage('notes/derived-del', { type: 'note', title: 'DD', compiled_truth: 'ok', frontmatter: { visibility: 'world', derived_from: ['notes/del-priv-orig'] } });
      expect(await target.getConfig('access.restrictions_present')).toBe('1');

      const pre250Source = {
        executeRaw: source.executeRaw.bind(source),
        getConfig: async (k: string) => (k === 'version' ? '250' : source.getConfig(k)),
      } as unknown as BrainEngine;

      const res = await copyMigrationFiles(pre250Source, target);
      expect(res.copied).toBe(0);
      expect(res.failed).toHaveLength(6);
      expect(res.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);
    } finally {
      await source.executeRaw('SET search_path TO public');
      await source.executeRaw('DROP SCHEMA IF EXISTS pre282_p7 CASCADE');
    }
  }, 60_000);

  test('p7/specialist-batched#2 + p7/red-team#2: handles servesPolicyFrom parity (serves_derived drop, explicit serves=several resume, sticky serves_since) and ignores search.remote_page_cap', async () => {
    await resetBrains();
    await source.putPage('notes/serves-doc', { type: 'note', title: 'Doc', compiled_truth: 'ok', frontmatter: {} });
    const docPage = (await source.getPage('notes/serves-doc'))!;
    await target.putPage('notes/serves-doc', { type: 'note', title: 'Doc', compiled_truth: 'ok', frontmatter: {} });
    await source.executeRaw(
      `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, size_bytes, content_hash, metadata)
       VALUES ('default', 'notes/serves-doc', $1, 'doc.pdf', 'notes/serves-doc/doc.pdf', 10, 'sha256:p7s', '{}'::jsonb)`,
      [docPage.id],
    );

    // Case 1: source relies solely on access.serves_derived='several' from >=2 access_members (no explicit access.serves='several') -> Attempt 1 must refuse
    await source.executeRaw(`INSERT INTO access_members (id, display_name) VALUES ('alice-example', 'Alice'), ('bob-example', 'Bob')`);
    expect(await source.getConfig('access.serves_derived')).toBe('several');
    const resDerivedOnly = await copyMigrationFiles(source, target);
    expect(resDerivedOnly.copied).toBe(0);
    expect(resDerivedOnly.failed).toHaveLength(1);
    expect(resDerivedOnly.failed[0]!.code).toBe('target_read_guard_missing');

    // Case 2: explicit access.serves='several' also refuses (whole-brain fail-closed because legacy migrate-engine does not migrate access_members)
    await source.setConfig('access.serves', 'several');
    const resExplicit1 = await copyMigrationFiles(source, target);
    expect(resExplicit1.copied).toBe(0);
    expect(resExplicit1.failed).toHaveLength(1);
    expect(resExplicit1.failed[0]!.code).toBe('target_read_guard_missing');

    // Case 2b: clean single-user source refuses a reused target that still has stale enabled access_members or access.serves='several'
    await source.executeRaw('DELETE FROM access_members');
    await source.executeRaw("DELETE FROM config WHERE key IN ('access.serves', 'access.serves_derived', 'access.serves_since')");
    await target.executeRaw(`INSERT INTO access_members (id, display_name) VALUES ('stale-member', 'Stale')`);
    const resStaleTargetAm = await copyMigrationFiles(source, target);
    expect(resStaleTargetAm.copied).toBe(0);
    expect(resStaleTargetAm.failed).toHaveLength(1);
    expect(resStaleTargetAm.failed[0]!.code).toBe('target_read_guard_missing');
    await target.executeRaw('DELETE FROM access_members');
    await target.setConfig('access.serves', 'several');
    await target.setConfig('access.serves_derived', 'one');
    await target.setConfig('access.serves_since', '2026-12-21T00:00:00.000Z');
    const resStaleTargetServes = await copyMigrationFiles(source, target);
    expect(resStaleTargetServes.copied).toBe(0);
    expect(resStaleTargetServes.failed).toHaveLength(1);
    expect(resStaleTargetServes.failed[0]!.code).toBe('target_read_guard_missing');

    // Case 3: clean single-user source onto former multi-member target with sticky serves_since + serves_derived='one' + restrictions_present='1'
    await source.executeRaw('DELETE FROM access_members');
    await source.executeRaw("DELETE FROM config WHERE key IN ('access.serves', 'access.serves_derived', 'access.serves_since')");
    await target.executeRaw("DELETE FROM config WHERE key = 'access.serves'");
    await target.setConfig('access.restrictions_present', '1');
    const resSticky = await copyMigrationFiles(source, target);
    expect(resSticky.copied).toBe(1);
    expect(resSticky.failed).toEqual([]);

    // Case 4: matching search.remote_page_cap='50' with source access.owner_member='alice-example' does not false-fail
    await source.setConfig('search.remote_page_cap', '50');
    await target.setConfig('search.remote_page_cap', '50');
    await source.setConfig('access.owner_member', 'alice-example');
    const resCap = await copyMigrationFiles(source, target);
    expect(resCap.copied).toBe(1);
    expect(resCap.failed).toEqual([]);
    await source.executeRaw("DELETE FROM config WHERE key = 'search.remote_page_cap'");
    await target.executeRaw("DELETE FROM config WHERE key = 'search.remote_page_cap'");
  }, 60_000);

  test('p8/targeted#1 + p8/specialist-batched#1 + p8/red-team#1 + p8/red-team#2: whole-brain fail-closed gate refuses ALL files (including unsorted/dangling) when source has enabled access_members or serves.several (even without serves_since)', async () => {
    await resetBrains();
    await source.putPage('notes/company-plan', { type: 'note', title: 'Plan', compiled_truth: 'internal', frontmatter: { visibility: 'world' } });
    const planPage = (await source.getPage('notes/company-plan'))!;
    await target.putPage('notes/company-plan', { type: 'note', title: 'Plan', compiled_truth: 'internal', frontmatter: { visibility: 'world' } });
    await source.executeRaw(
      `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, size_bytes, content_hash, metadata)
       VALUES ('default', NULL, NULL, 'payroll.pdf', 'unsorted/payroll.pdf', 10, 'sha256:p8u1', '{}'::jsonb),
              ('default', 'notes/dangling', NULL, 'dangle.pdf', 'notes/dangling/dangle.pdf', 10, 'sha256:p8u2', '{}'::jsonb),
              ('default', 'notes/company-plan', $1, 'roadmap.pdf', 'notes/company-plan/roadmap.pdf', 42, 'sha256:p8u3', '{}'::jsonb)`,
      [planPage.id],
    );

    // Case 1 (p8/red-team#1): 1 enabled labelled_only=true member ('bot-guest') bound via mcp.stdio_member
    await source.executeRaw(`INSERT INTO access_members (id, display_name, labelled_only) VALUES ('bot-guest', 'Guest Bot', true)`);
    await source.setConfig('mcp.stdio_member', 'bot-guest');
    const resLabelledMember = await copyMigrationFiles(source, target);
    expect(resLabelledMember.copied).toBe(0);
    expect(resLabelledMember.failed).toHaveLength(3);
    expect(resLabelledMember.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);

    // Case 2 (p8/targeted#1 + p8/specialist-batched#1): 2 access_members (serves_derived='several', no explicit access.serves) refuses unsorted + dangling + bound files
    await source.executeRaw("DELETE FROM config WHERE key = 'mcp.stdio_member'");
    await source.executeRaw(`INSERT INTO access_members (id, display_name) VALUES ('bob-example', 'Bob')`);
    const resDerivedUnsorted = await copyMigrationFiles(source, target);
    expect(resDerivedUnsorted.copied).toBe(0);
    expect(resDerivedUnsorted.failed).toHaveLength(3);
    expect(resDerivedUnsorted.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);

    // Case 3 (p8/red-team#2): explicit access.serves='several' with NO access.serves_since row (and 0 access_members) refuses all files instead of letting target trigger mint a 14-day grace window
    await source.executeRaw('DELETE FROM access_members');
    await source.setConfig('access.serves', 'several');
    await source.executeRaw("DELETE FROM config WHERE key = 'access.serves_since'");
    const resNoSince = await copyMigrationFiles(source, target);
    expect(resNoSince.copied).toBe(0);
    expect(resNoSince.failed).toHaveLength(3);
    expect(resNoSince.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);

    // Positive control: clean single-user source (0 enabled access_members, serves.several=false) copies all 3 files cleanly
    await source.executeRaw("DELETE FROM config WHERE key IN ('access.serves', 'access.serves_derived', 'access.serves_since')");
    const resClean = await copyMigrationFiles(source, target);
    expect(resClean.copied).toBe(3);
    expect(resClean.failed).toEqual([]);
  }, 60_000);

  test('p8/targeted#2 + p8/specialist-batched#2: pre-v285 pages schema (lacking page_readers/folder_rule_ids) fails closed on world synthesized concepts and renamed-origin atoms', async () => {
    await resetBrains();
    await source.executeRaw('CREATE SCHEMA IF NOT EXISTS pre282_p8');
    try {
      await source.executeRaw('SET search_path TO pre282_p8, public');
      await source.executeRaw(`CREATE TABLE pre282_p8.pages (
        id SERIAL PRIMARY KEY,
        slug TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'note',
        source_id TEXT NOT NULL DEFAULT 'default',
        frontmatter JSONB NOT NULL DEFAULT '{}'::jsonb,
        deleted_at TIMESTAMPTZ
      )`);
      await source.executeRaw(`CREATE TABLE pre282_p8.files (
        id SERIAL PRIMARY KEY,
        source_id TEXT NOT NULL DEFAULT 'default',
        page_slug TEXT,
        page_id INTEGER,
        filename TEXT NOT NULL,
        storage_path TEXT NOT NULL,
        mime_type TEXT,
        size_bytes BIGINT,
        content_hash TEXT,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ DEFAULT now()
      )`);
      await source.executeRaw(`CREATE TABLE pre282_p8.config (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
      await source.executeRaw(`INSERT INTO pre282_p8.config (key, value) VALUES ('version', '250')`);
      await source.executeRaw(`INSERT INTO pre282_p8.pages (id, slug, type, source_id, frontmatter, deleted_at) VALUES
        (1, 'concepts/synth-world', 'concept', 'default', '{"visibility":"world","synthesized_by":"llm"}'::jsonb, NULL),
        (2, 'atoms/renamed-world', 'atom', 'default', '{"visibility":"world","source_slug":"notes/old-slug"}'::jsonb, NULL)`);
      await source.executeRaw(`INSERT INTO pre282_p8.files (source_id, page_slug, page_id, filename, storage_path, size_bytes, content_hash, metadata) VALUES
        ('default', 'concepts/synth-world', 1, 'synth.pdf', 'concepts/synth-world/synth.pdf', 10, 'sha256:p8c1', '{}'::jsonb),
        ('default', 'atoms/renamed-world', 2, 'atom.pdf', 'atoms/renamed-world/atom.pdf', 10, 'sha256:p8c2', '{}'::jsonb)`);

      await target.putPage('concepts/synth-world', { type: 'concept', title: 'Synth', compiled_truth: 'ok', frontmatter: { visibility: 'world', synthesized_by: 'llm' } });
      await target.putPage('atoms/renamed-world', { type: 'atom', title: 'Atom', compiled_truth: 'ok', frontmatter: { visibility: 'world', source_slug: 'notes/old-slug' } });

      const pre250Source = {
        executeRaw: source.executeRaw.bind(source),
        getConfig: async (k: string) => (k === 'version' ? '250' : source.getConfig(k)),
      } as unknown as BrainEngine;

      const res = await copyMigrationFiles(pre250Source, target);
      expect(res.copied).toBe(0);
      expect(res.failed).toHaveLength(2);
      expect(res.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);
    } finally {
      await source.executeRaw('SET search_path TO public');
      await source.executeRaw('DROP SCHEMA IF EXISTS pre282_p8 CASCADE');
    }
  }, 60_000);
});
