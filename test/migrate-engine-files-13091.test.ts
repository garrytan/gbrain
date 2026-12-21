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

let source: PGLiteEngine;
let target: PGLiteEngine;

beforeAll(async () => {
  source = new PGLiteEngine();
  await source.connect({});
  await source.initSchema();
  target = new PGLiteEngine();
  await target.connect({});
  await target.initSchema();
}, 120_000);

afterEach(() => {
  _resetCliExitVerdictForTests();
  process.exitCode = 0;
});

afterAll(async () => {
  await source.disconnect();
  await target.disconnect();
});

async function resetBrains(): Promise<void> {
  for (const eng of [source, target]) {
    await eng.executeRaw('DELETE FROM files');
    await eng.executeRaw('DELETE FROM pages');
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

  test('fails closed (cross_source_soft_deleted_restricted_page) when another source has a soft-deleted private or readable_by page with the same slug', async () => {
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
      'cross_source_soft_deleted_restricted_page',
      'cross_source_soft_deleted_restricted_page',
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
      expect(res.failed[0]!.code).toBe('cross_source_soft_deleted_restricted_page');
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
});
