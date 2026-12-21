/**
 * #13091 — unit tests for `copyMigrationFiles`, `verifyTarget` files parity,
 * `targetHasFileRows`, `reportFileRowFailures`, and `formatFilesSummaryDetail`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { copyMigrationFiles, verifyTarget } from '../src/commands/migrate-engine.ts';
import {
  COPIED_FILES_COUNT_SQL,
  formatFilesSummaryDetail,
  reportFileRowFailures,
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
});

afterAll(async () => {
  await source.disconnect();
  await target.disconnect();
});

describe('copyMigrationFiles (#13091)', () => {
  test('copies every files column cleanly, remaps page_id across sources, handles NULL metadata and >4GiB BIGINT, and converges idempotently', async () => {
    await source.executeRaw('DELETE FROM files');
    await source.executeRaw('DELETE FROM pages');
    await source.executeRaw("DELETE FROM sources WHERE id <> 'default'");
    await target.executeRaw('DELETE FROM files');
    await target.executeRaw('DELETE FROM pages');
    await target.executeRaw("DELETE FROM sources WHERE id <> 'default'");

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

    let ticks = 0;
    const first = await copyMigrationFiles(source, target, () => { ticks++; });
    expect(first).toEqual({ copied: 4, failed: [], table_missing: false });
    expect(ticks).toBe(4);

    // Idempotent re-run converges to exact same rows without PK/storage_path conflict
    const second = await copyMigrationFiles(source, target);
    expect(second).toEqual({ copied: 4, failed: [], table_missing: false });

    const rows = await target.executeRaw<{
      id: number; source_id: string; page_slug: string | null; page_id: number | null;
      storage_path: string; size_bytes: string | null; metadata_type: string; metadata_text: string;
    }>(
      `SELECT id, source_id, page_slug, page_id, storage_path, size_bytes::text AS size_bytes,
              jsonb_typeof(metadata) AS metadata_type, metadata::text AS metadata_text
         FROM files ORDER BY id`,
    );
    expect(rows).toHaveLength(4);
    const byPath = new Map(rows.map((r) => [r.storage_path, r]));
    expect(Number(byPath.get('alpha/img.png')!.page_id)).toBe(tgtAlpha.id);
    expect(JSON.parse(byPath.get('alpha/img.png')!.metadata_text)).toEqual({ k: 'v', n: 1 });
    expect(Number(byPath.get('beta/img.png')!.page_id)).toBe(tgtBeta.id);
    expect(byPath.get('beta/img.png')!.size_bytes).toBe('5368709120');
    expect(byPath.get('unsorted/empty.bin')!.size_bytes).toBe('0');
    expect(byPath.get('unsorted/empty.bin')!.page_id).toBeNull();
    expect(byPath.get('unsorted/empty.bin')!.metadata_type).toBe('object');
    expect(JSON.parse(byPath.get('unsorted/empty.bin')!.metadata_text)).toEqual({});
    expect(byPath.get('notes/deleted-example/gone.png')!.page_id).toBeNull();

    // Post-copy insert must advance past MAX(id)
    const maxId = Math.max(...rows.map((r) => Number(r.id)));
    const fresh = await target.upsertFile({
      source_id: 'default', page_slug: null, filename: 'next.txt',
      storage_path: 'unsorted/next.txt', mime_type: 'text/plain', size_bytes: 5, content_hash: 'sha256:next', metadata: {},
    });
    expect(fresh.id).toBeGreaterThan(maxId);

    // Restore source NOT NULL constraint for subsequent tests
    await source.executeRaw("UPDATE files SET metadata = '{}'::jsonb WHERE metadata IS NULL");
    await source.executeRaw('ALTER TABLE files ALTER COLUMN metadata SET NOT NULL');
  }, 60_000);

  test('empty files table wipes stale target rows and returns copied=0', async () => {
    await source.executeRaw('DELETE FROM files');
    await target.executeRaw('DELETE FROM files');
    await target.upsertFile({
      source_id: 'default', page_slug: null, filename: 'leftover.bin',
      storage_path: 'unsorted/leftover.bin', mime_type: null, size_bytes: 1, content_hash: 'sha256:l', metadata: {},
    });
    expect(await targetHasFileRows(target)).toBe(true);

    const res = await copyMigrationFiles(source, target);
    expect(res).toEqual({ copied: 0, failed: [], table_missing: false });
    expect(await targetHasFileRows(target)).toBe(false);
  }, 60_000);

  test('missing files table returns table_missing=true cleanly', async () => {
    const emptySchema = {
      executeRaw: async () => [],
    } as unknown as BrainEngine;
    const res = await copyMigrationFiles(emptySchema, target);
    expect(res).toEqual({ copied: 0, failed: [], table_missing: true });
    expect(formatFilesSummaryDetail(res)).toBe('0 (source schema predates the files table)');
  });

  test('run-scoped insert failure (connection_lost / 25P02) aborts copyMigrationFiles instead of recording a row failure', async () => {
    await source.executeRaw('DELETE FROM files');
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

  test('verifyTarget checks files count parity and fails closed on mismatch or count error', async () => {
    const fakeEngine = (pageCount: number, timelineCount: number, filesCount: number | Error) =>
      ({
        getStats: async () => ({ page_count: pageCount, chunk_count: pageCount, embedded_chunks: pageCount }),
        getHealth: async () => ({ embed_coverage: 1, missing_embeddings: 0 }),
        executeRaw: async (sql: string) => {
          if (sql === COPIED_FILES_COUNT_SQL) {
            if (filesCount instanceof Error) throw filesCount;
            return [{ count: String(filesCount) }];
          }
          if (sql.includes('timeline_entries')) return [{ count: String(timelineCount) }];
          return [];
        },
        getConfig: async () => '999',
      }) as unknown as BrainEngine;

    const origLog = console.log;
    const origWarn = console.warn;
    const logs: string[] = [];
    const warns: string[] = [];
    console.log = (...a: unknown[]) => logs.push(a.join(' '));
    console.warn = (...a: unknown[]) => warns.push(a.join(' '));
    try {
      expect(await verifyTarget(fakeEngine(5, 2, 3), 5, 2, 3)).toBe(true);
      expect(logs.join('\n')).toContain('ok  files: 3 (matches source)');
      expect(await verifyTarget(fakeEngine(5, 2, 2), 5, 2, 3)).toBe(false);
      expect(warns.join('\n')).toContain('WARN files: 2 (source had 3)');
      expect(await verifyTarget(fakeEngine(5, 2, new Error('files count failed')), 5, 2, 3)).toBe(false);
      expect(warns.join('\n')).toContain('WARN files: could not count (files count failed)');
    } finally {
      console.log = origLog;
      console.warn = origWarn;
    }
  });
});
