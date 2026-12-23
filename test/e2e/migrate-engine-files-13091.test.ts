/**
 * #13091 — legacy `runMigrateEngine` must copy and verify the `files` table
 * in both directions (Postgres 16 <-> PGLite), report refused file rows under
 * a dedicated heading, gate the `config.json` flip on zero file failures,
 * include `files` in the #4350 summary, and verify `files` count parity in
 * `verifyTarget()`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { copyMigrationConfig, copyMigrationFiles, copyMigrationSources, copyPageToTarget, runMigrateEngine, verifyTarget } from '../../src/commands/migrate-engine.ts';
import { countMigrationFiles, reportFileRowFailures, verifyFilesParity } from '../../src/commands/migrate-files.ts';
import { loadConfigFileOnly } from '../../src/core/config.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../../src/core/cli-force-exit.ts';
import { __aliasPolicyEngineCountForTests, __resetPrivateVisibilityCacheForTests, withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { hasDatabase } from './helpers.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';

const describePg = hasDatabase() ? describe : describe.skip;
const DB_URL = process.env.DATABASE_URL ?? '';
const LARGE_SIZE_BYTES = 5_368_709_120; // 5 GiB (> INT4 max 2^31-1)

interface SeededIds {
  alphaPageId: number;
  betaPageId: number;
  maxFileId: number;
  expectedFiles: number;
  timestamps: Map<string, string>;
}

/**
 * A whole move refuses a brain with folder rules before it copies anything, so the attachment guards behind that refusal
 * run here on their own: this checks the refusal, then copies the live pages only, so a guard that needs a deleted page is missing, and runs the attachment step.
 */
async function refusedThenFilesStep(source: BrainEngine, target: BrainEngine, move: () => Promise<void>): Promise<void> {
  await expect(move()).rejects.toMatchObject({ code: 'writer_coordinator_required', reason: 'folder_rules_not_moved' });
  expect(await target.executeRaw('SELECT slug FROM pages')).toEqual([]);
  await copyMigrationSources(source, target);
  for (const { source_id, slug } of await source.listAllPageRefs()) await copyPageToTarget(source, target, (await source.getPage(slug, { sourceId: source_id }))!);
  const files = await copyMigrationFiles(source, target);
  await copyMigrationConfig(source, target);
  reportFileRowFailures(files, { targetEngine: target.kind === 'pglite' ? 'pglite' : 'postgres' });
  await verifyFilesParity(target, await countMigrationFiles(source));
}

/** The same for a PGLite target, opened once the move was refused. */
async function refusedThenFilesStepAt(source: BrainEngine, path: string, move: () => Promise<void>): Promise<void> {
  const target = new PGLiteEngine();
  await refusedThenFilesStep(source, target, async () => {
    try { await move(); } finally { await target.connect({ database_path: path }); }
  }).finally(() => target.disconnect());
}

async function seedRichFilesBrain(engine: BrainEngine): Promise<SeededIds> {
  await engine.executeRaw(`INSERT INTO sources (id, name, config)
    VALUES ('alpha', 'Source Alpha', '{}'::jsonb),
           ('beta',  'Source Beta',  '{}'::jsonb)`);

  await engine.putPage('people/alice-example', {
    type: 'person', title: 'Alice Alpha', compiled_truth: 'Alpha view of Alice.', frontmatter: {},
  }, { sourceId: 'alpha' });
  await engine.putPage('people/alice-example', {
    type: 'person', title: 'Alice Beta', compiled_truth: 'Beta view of Alice.', frontmatter: {},
  }, { sourceId: 'beta' });
  await engine.putPage('notes/deleted-private', {
    type: 'note', title: 'Deleted Private Note', compiled_truth: 'Will be soft-deleted.', frontmatter: { visibility: 'private' },
  }, { sourceId: 'default' });
  await engine.putPage('notes/deleted-restricted', {
    type: 'note', title: 'Deleted Restricted Note', compiled_truth: 'Restricted and soft-deleted.', frontmatter: { readable_by: ['alice-example'] },
  }, { sourceId: 'default' });
  await engine.putPage('notes/index', {
    type: 'note', title: 'Index', compiled_truth: 'Landing page.', frontmatter: {},
  }, { sourceId: 'default' });

  const alphaPage = (await engine.getPage('people/alice-example', { sourceId: 'alpha' }))!;
  const betaPage = (await engine.getPage('people/alice-example', { sourceId: 'beta' }))!;
  const deletedPrivatePage = (await engine.getPage('notes/deleted-private', { sourceId: 'default' }))!;
  const deletedRestrictedPage = (await engine.getPage('notes/deleted-restricted', { sourceId: 'default' }))!;

  // 1. Bound file in alpha (same slug as beta) with nested JSONB metadata + binary mime
  await engine.executeRaw(
    `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata, created_at)
     VALUES ('alpha', 'people/alice-example', $1, 'portrait.png', 'alpha/people/alice-example/portrait.png', 'image/png', 245760, 'sha256:alpha-portrait',
             '{"storage":"supabase","width":1920,"height":1080,"nested":{"variant":"alpha","tags":["headshot","verified"]}}'::jsonb,
             '2025-03-10T12:34:56.123456Z'::timestamptz)`,
    [alphaPage.id],
  );
  // 2. Bound file in beta (same slug collision -> must remap to beta target page_id)
  await engine.executeRaw(
    `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata, created_at)
     VALUES ('beta', 'people/alice-example', $1, 'portrait.png', 'beta/people/alice-example/portrait.png', 'image/png', 131072, 'sha256:beta-portrait',
             '{"storage":"git","nested":{"variant":"beta"}}'::jsonb,
             '2025-04-11T08:15:30.654321Z'::timestamptz)`,
    [betaPage.id],
  );
  // 3. Unsorted large binary (> 4 GiB BIGINT) with NULL page_slug & NULL page_id
  await engine.executeRaw(
    `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata, created_at)
     VALUES ('default', NULL, NULL, 'dataset-2026.tar.zst', 'unsorted/dataset-2026.tar.zst', 'application/octet-stream', $1::bigint, 'sha256:large-bin',
             '{"kind":"archive","multipart":true}'::jsonb,
             '2025-05-01T00:00:01.000001Z'::timestamptz)`,
    [String(LARGE_SIZE_BYTES)],
  );
  // 4. Unbound legacy row: page_slug set, page_id NULL, 0-byte empty file, NULL mime_type
  await engine.executeRaw(
    `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata, created_at)
     VALUES ('default', 'notes/index', NULL, 'empty.dat', 'legacy/notes/index/empty.dat', NULL, 0, 'sha256:e3b0c44298fc',
             '{}'::jsonb,
             '2025-06-02T09:00:00Z'::timestamptz)`,
  );
  // 5a & 5b. Files tied to soft-deleted private & readable_by-restricted pages (must be excluded so target never leaks them)
  await engine.executeRaw(
    `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata, created_at)
     VALUES ('default', 'notes/deleted-private', $1, 'secret-diagram.webp', 'notes/deleted-private/secret-diagram.webp', 'image/webp', 4096, 'sha256:deleted-priv-img',
             '{"origin":"soft-deleted-private"}'::jsonb,
             '2025-07-03T10:11:12Z'::timestamptz),
            ('default', 'notes/deleted-restricted', NULL, 'restricted-note.pdf', 'notes/deleted-restricted/restricted-note.pdf', 'application/pdf', 2048, 'sha256:deleted-rest-pdf',
             '{"origin":"soft-deleted-restricted"}'::jsonb,
             '2025-07-04T10:11:12Z'::timestamptz)`,
    [deletedPrivatePage.id],
  );
  await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id IN ($1, $2)`, [deletedPrivatePage.id, deletedRestrictedPage.id]);

  // 6. Unicode / quoted filename & metadata + SQL NULL metadata edge case (dropped NOT NULL on degraded source)
  await engine.executeRaw(
    `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata, created_at)
     VALUES ('alpha', 'people/alice-example', $1, 'café (draft) ''v2''.pdf', 'alpha/people/alice-example/café (draft) ''v2''.pdf', 'application/pdf', NULL, 'sha256:unicode-null-meta',
             '{}'::jsonb,
             '2025-08-04T14:15:16Z'::timestamptz)`,
    [alphaPage.id],
  );
  await engine.executeRaw('ALTER TABLE files ALTER COLUMN metadata DROP NOT NULL');
  await engine.executeRaw(`UPDATE files SET metadata = NULL WHERE content_hash = 'sha256:unicode-null-meta'`);

  // 7. Row used by constraint-failure tests (harmless on normal runs)
  await engine.executeRaw(
    `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata, created_at)
     VALUES ('default', 'notes/index', NULL, 'poison.bin', 'default/notes/index/poison.bin', 'application/octet-stream', 512, 'sha256:poison-bin',
             '{"note":"clean"}'::jsonb,
             '2025-09-05T16:17:18Z'::timestamptz)`,
  );

  const all = await engine.executeRaw<{ id: number; storage_path: string; ts: string }>(
    `SELECT id, storage_path,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ts
       FROM files ORDER BY id`,
  );
  const timestamps = new Map(all.map(r => [r.storage_path, r.ts]));
  const excluded = new Set([
    'notes/deleted-private/secret-diagram.webp',
    'notes/deleted-restricted/restricted-note.pdf',
  ]);
  const liveRows = all.filter(r => !excluded.has(r.storage_path));
  return {
    alphaPageId: alphaPage.id,
    betaPageId: betaPage.id,
    maxFileId: Math.max(...liveRows.map(r => Number(r.id))),
    expectedFiles: liveRows.length,
    timestamps,
  };
}

async function assertMigratedFilesMatch(target: BrainEngine, seeded: SeededIds): Promise<void> {
  const rows = await target.executeRaw<{
    id: number;
    source_id: string;
    page_slug: string | null;
    page_id: number | null;
    filename: string;
    storage_path: string;
    mime_type: string | null;
    size_bytes: string | null;
    content_hash: string;
    metadata_type: string;
    metadata_text: string;
    created_at_text: string;
  }>(`SELECT id, source_id, page_slug, page_id, filename, storage_path, mime_type,
             size_bytes::text AS size_bytes, content_hash,
             jsonb_typeof(metadata) AS metadata_type,
             metadata::text AS metadata_text,
             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_text
        FROM files ORDER BY id`);

  expect(rows).toHaveLength(seeded.expectedFiles);

  const targetAlpha = (await target.getPage('people/alice-example', { sourceId: 'alpha' }))!;
  const targetBeta = (await target.getPage('people/alice-example', { sourceId: 'beta' }))!;
  expect(targetAlpha.id).not.toBe(targetBeta.id);

  const byPath = new Map(rows.map(r => [r.storage_path, r]));

  // 1. Alpha portrait: remapped to targetAlpha.id, native JSONB object preserved
  const alphaRow = byPath.get('alpha/people/alice-example/portrait.png')!;
  expect(alphaRow.source_id).toBe('alpha');
  expect(alphaRow.page_slug).toBe('people/alice-example');
  expect(Number(alphaRow.page_id)).toBe(targetAlpha.id);
  expect(alphaRow.mime_type).toBe('image/png');
  expect(alphaRow.size_bytes).toBe('245760');
  expect(alphaRow.content_hash).toBe('sha256:alpha-portrait');
  expect(alphaRow.metadata_type).toBe('object');
  expect(JSON.parse(alphaRow.metadata_text)).toEqual({
    storage: 'supabase', width: 1920, height: 1080, nested: { variant: 'alpha', tags: ['headshot', 'verified'] },
  });
  expect(alphaRow.created_at_text).toBe(seeded.timestamps.get(alphaRow.storage_path)!);
  expect(alphaRow.created_at_text).toBe('2025-03-10T12:34:56.123456Z');

  // 2. Beta portrait: remapped to targetBeta.id (NOT targetAlpha.id)
  const betaRow = byPath.get('beta/people/alice-example/portrait.png')!;
  expect(betaRow.source_id).toBe('beta');
  expect(Number(betaRow.page_id)).toBe(targetBeta.id);
  expect(betaRow.metadata_type).toBe('object');
  expect(JSON.parse(betaRow.metadata_text)).toEqual({ storage: 'git', nested: { variant: 'beta' } });

  // 3. Large >4GiB unsorted file
  const largeRow = byPath.get('unsorted/dataset-2026.tar.zst')!;
  expect(largeRow.page_slug).toBeNull();
  expect(largeRow.page_id).toBeNull();
  expect(largeRow.size_bytes).toBe(String(LARGE_SIZE_BYTES));
  expect(largeRow.mime_type).toBe('application/octet-stream');
  expect(largeRow.metadata_type).toBe('object');

  // 4. Empty 0-byte unbound legacy row
  const emptyRow = byPath.get('legacy/notes/index/empty.dat')!;
  expect(emptyRow.page_slug).toBe('notes/index');
  expect(emptyRow.page_id).toBeNull();
  expect(emptyRow.size_bytes).toBe('0');
  expect(emptyRow.mime_type).toBeNull();
  expect(JSON.parse(emptyRow.metadata_text)).toEqual({});

  // 5. Soft-deleted private & readable_by-restricted page attachments were excluded (never leaked to remote callers)
  expect(byPath.has('notes/deleted-private/secret-diagram.webp')).toBe(false);
  expect(byPath.has('notes/deleted-restricted/restricted-note.pdf')).toBe(false);
  const remoteList = await operationsByName.file_list!.handler(
    { engine: target, config: { engine: 'pglite' }, remote: true } as unknown as OperationContext,
    {},
  ) as Array<{ storage_path: string }>;
  const remotePaths = new Set(remoteList.map(r => r.storage_path));
  expect(remotePaths.has('notes/deleted-private/secret-diagram.webp')).toBe(false);
  expect(remotePaths.has('notes/deleted-restricted/restricted-note.pdf')).toBe(false);

  // 6. SQL NULL metadata coalesced to '{}' JSONB object, unicode filename preserved, page_id remapped
  const nullMetaRow = byPath.get("alpha/people/alice-example/café (draft) 'v2'.pdf")!;
  expect(nullMetaRow.filename).toBe("café (draft) 'v2'.pdf");
  expect(Number(nullMetaRow.page_id)).toBe(targetAlpha.id);
  expect(nullMetaRow.size_bytes).toBeNull();
  expect(nullMetaRow.metadata_type).toBe('object');
  expect(JSON.parse(nullMetaRow.metadata_text)).toEqual({});

  // Sequence bumped past MAX(id): post-migration upsertFile allocates a fresh id > maxFileId
  const fresh = await target.upsertFile({
    source_id: 'default',
    page_slug: 'notes/index',
    filename: 'post-migrate.txt',
    storage_path: 'default/notes/index/post-migrate.txt',
    mime_type: 'text/plain',
    size_bytes: 12,
    content_hash: 'sha256:post-migrate',
    metadata: { after: true },
  });
  expect(fresh.created).toBe(true);
  expect(fresh.id).toBeGreaterThan(seeded.maxFileId);
}

describePg('runMigrateEngine files table migration PGLite <-> Postgres 16 (#13091)', () => {
  const origEnv = {
    DATABASE_URL: process.env.DATABASE_URL,
    GBRAIN_DATABASE_URL: process.env.GBRAIN_DATABASE_URL,
    GBRAIN_HOME: process.env.GBRAIN_HOME,
  };
  let pgTemplate: Awaited<ReturnType<typeof persistencePostgresTemplate>>;

  beforeAll(async () => {
    configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
    assertSafeE2eDatabaseUrl(DB_URL);
    pgTemplate = await persistencePostgresTemplate(DB_URL);
  }, 150_000);

  afterEach(() => {
    __resetPrivateVisibilityCacheForTests();
    _resetCliExitVerdictForTests();
    process.exitCode = 0;
  });

  afterAll(async () => {
    await pgTemplate?.dispose();
    resetGateway();
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  function setupHome(configObj: Record<string, unknown>): { home: string; cleanup: () => void } {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-13091-'));
    const gbrainDir = join(home, '.gbrain');
    mkdirSync(gbrainDir, { recursive: true });
    writeFileSync(join(gbrainDir, 'config.json'), JSON.stringify({ ...LEGACY_EMBEDDING_CONFIG, ...configObj }, null, 2));
    process.env.GBRAIN_HOME = home;
    delete process.env.DATABASE_URL;
    delete process.env.GBRAIN_DATABASE_URL;
    return { home, cleanup: () => rmSync(home, { recursive: true, force: true }) };
  }

  test('Postgres 16 -> PGLite copies all files rows, remaps page_id, coalesces NULL metadata, reports summary, and verifies parity', async () => {
    const pgSource = await pgTemplate.clone();
    const { home, cleanup } = setupHome({ engine: 'postgres', database_url: 'postgresql://unused/source' });
    const targetPath = join(home, 'target.pglite');
    const origLog = console.log;
    const origWarn = console.warn;
    let target: PGLiteEngine | null = null;
    try {
      const seeded = await seedRichFilesBrain(pgSource.engine);
      const logs: string[] = [];
      const warns: string[] = [];
      console.log = (...a: unknown[]) => logs.push(a.join(' '));
      console.warn = (...a: unknown[]) => warns.push(a.join(' '));
      try {
        await runMigrateEngine(pgSource.engine, ['--to', 'pglite', '--path', targetPath]);
      } finally {
        console.log = origLog;
        console.warn = origWarn;
      }

      expect(currentExitCode()).toBe(0);
      expect(loadConfigFileOnly()?.engine).toBe('pglite');
      const stdout = logs.join('\n');
      expect(stdout).toMatch(/files\s+6 \(2 skipped: page soft-deleted\)/);
      expect(stdout).toContain('ok  files: 6 (matches source)');
      expect(warns.join('\n')).not.toContain('WARN files:');

      target = new PGLiteEngine();
      await target.connect({ database_path: targetPath });
      await assertMigratedFilesMatch(target, seeded);
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      if (target) await target.disconnect();
      await pgSource.close();
      cleanup();
    }
  }, 150_000);

  test('PGLite -> Postgres 16 copies all files rows, preserves JSONB and BIGINT, reports summary, and verifies parity', async () => {
    const pgTarget = await pgTemplate.clone();
    const targetUrl = (() => {
      const u = new URL(DB_URL);
      return pgTarget.engine.executeRaw<{ db: string }>('SELECT current_database() AS db').then(([{ db }]) => {
        u.pathname = `/${db}`;
        return u.toString();
      });
    })();
    const { home, cleanup } = setupHome({ engine: 'pglite', database_path: join(tmpdir(), 'placeholder.pglite') });
    const sourcePath = join(home, 'source.pglite');
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ ...LEGACY_EMBEDDING_CONFIG, engine: 'pglite', database_path: sourcePath }, null, 2));
    const origLog = console.log;
    const origWarn = console.warn;
    let source: PGLiteEngine | null = null;
    try {
      const resolvedUrl = await targetUrl;
      source = new PGLiteEngine();
      await source.connect({ database_path: sourcePath });
      await source.initSchema();
      const seeded = await seedRichFilesBrain(source);

      const logs: string[] = [];
      const warns: string[] = [];
      console.log = (...a: unknown[]) => logs.push(a.join(' '));
      console.warn = (...a: unknown[]) => warns.push(a.join(' '));
      try {
        await runMigrateEngine(source, ['--to', 'postgres', '--url', resolvedUrl]);
      } finally {
        console.log = origLog;
        console.warn = origWarn;
      }

      expect(currentExitCode()).toBe(0);
      expect(loadConfigFileOnly()?.engine).toBe('postgres');
      const stdout = logs.join('\n');
      expect(stdout).toMatch(/files\s+6 \(2 skipped: page soft-deleted\)/);
      expect(stdout).toContain('ok  files: 6 (matches source)');
      expect(warns.join('\n')).not.toContain('WARN files:');

      await assertMigratedFilesMatch(pgTarget.engine, seeded);
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      if (source) await source.disconnect();
      await pgTarget.close();
      cleanup();
    }
  }, 150_000);

  test('idempotent --force re-migration PGLite -> Postgres 16 wipes stale target files and converges cleanly', async () => {
    const pgTarget = await pgTemplate.clone();
    const [{ db }] = await pgTarget.engine.executeRaw<{ db: string }>('SELECT current_database() AS db');
    const u = new URL(DB_URL); u.pathname = `/${db}`; const resolvedUrl = u.toString();
    const { home, cleanup } = setupHome({ engine: 'pglite', database_path: join(tmpdir(), 'placeholder.pglite') });
    const sourcePath = join(home, 'source-idem.pglite');
    const configPath = join(home, '.gbrain', 'config.json');
    const writePgliteCfg = () => writeFileSync(configPath, JSON.stringify({ ...LEGACY_EMBEDDING_CONFIG, engine: 'pglite', database_path: sourcePath }, null, 2));
    writePgliteCfg();
    const origLog = console.log;
    let source: PGLiteEngine | null = null;
    try {
      source = new PGLiteEngine();
      await source.connect({ database_path: sourcePath });
      await source.initSchema();
      await source.putPage('notes/a', { type: 'note', title: 'A', compiled_truth: 'body', frontmatter: {} });
      const p = (await source.getPage('notes/a'))!;
      await source.upsertFile({
        source_id: 'default', page_slug: 'notes/a', page_id: p.id, filename: 'keep.png',
        storage_path: 'default/notes/a/keep.png', mime_type: 'image/png', size_bytes: 100, content_hash: 'sha256:keep', metadata: { v: 1 },
      });

      // Seed a stale file row on target before --force migration
      await pgTarget.engine.upsertFile({
        source_id: 'default', page_slug: 'notes/stale', filename: 'stale.png',
        storage_path: 'default/notes/stale/stale.png', mime_type: 'image/png', size_bytes: 50, content_hash: 'sha256:stale', metadata: {},
      });

      console.log = () => {};
      try {
        await runMigrateEngine(source, ['--to', 'postgres', '--url', resolvedUrl, '--force']);
        expect(currentExitCode()).toBe(0);
        // stampLegacyMigrationReceiptAfterClose closes source after a clean pglite->postgres run; reopen and re-run --force
        _resetCliExitVerdictForTests();
        writePgliteCfg();
        source = new PGLiteEngine();
        await source.connect({ database_path: sourcePath });
        await runMigrateEngine(source, ['--to', 'postgres', '--url', resolvedUrl, '--force']);
        expect(currentExitCode()).toBe(0);
      } finally {
        console.log = origLog;
      }

      const rows = await pgTarget.engine.executeRaw<{ storage_path: string; page_id: number | null }>(
        'SELECT storage_path, page_id FROM files ORDER BY id',
      );
      const targetPage = (await pgTarget.engine.getPage('notes/a'))!;
      expect(rows).toEqual([{ storage_path: 'default/notes/a/keep.png', page_id: targetPage.id }]);
    } finally {
      console.log = origLog;
      if (source) await source.disconnect();
      await pgTarget.close();
      cleanup();
    }
  }, 150_000);

  test('simulated files copy failure (PGLite -> Postgres 16) prints dedicated files heading, refuses config flip, fails verifyTarget, and resumes cleanly', async () => {
    const pgTarget = await pgTemplate.clone();
    const [{ db }] = await pgTarget.engine.executeRaw<{ db: string }>('SELECT current_database() AS db');
    const u = new URL(DB_URL); u.pathname = `/${db}`; const resolvedUrl = u.toString();
    const { home, cleanup } = setupHome({ engine: 'pglite', database_path: join(tmpdir(), 'placeholder.pglite') });
    const sourcePath = join(home, 'source-fail.pglite');
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ ...LEGACY_EMBEDDING_CONFIG, engine: 'pglite', database_path: sourcePath }, null, 2));
    const origLog = console.log;
    const origErr = console.error;
    const origWarn = console.warn;
    let source: PGLiteEngine | null = null;
    try {
      source = new PGLiteEngine();
      await source.connect({ database_path: sourcePath });
      await source.initSchema();
      const seeded = await seedRichFilesBrain(source);

      // Simulate a target-side files copy refusal on exactly one row
      await pgTarget.engine.executeRaw("ALTER TABLE files ADD CONSTRAINT reject_poison_file CHECK (filename <> 'poison.bin')");

      const logs: string[] = [];
      const errs: string[] = [];
      const warns: string[] = [];
      console.log = (...a: unknown[]) => logs.push(a.join(' '));
      console.error = (...a: unknown[]) => errs.push(a.join(' '));
      console.warn = (...a: unknown[]) => warns.push(a.join(' '));
      try {
        await runMigrateEngine(source, ['--to', 'postgres', '--url', resolvedUrl]);
      } finally {
        console.log = origLog;
        console.error = origErr;
        console.warn = origWarn;
      }

      // Refusal invariants: exit 1, dedicated files heading (NOT open-loop heading), config NOT flipped, manifest preserved
      expect(currentExitCode()).toBe(1);
      const stderr = errs.join('\n');
      expect(stderr).toContain('1 file row(s) FAILED to copy:');
      expect(stderr).toContain('reject_poison_file');
      expect(stderr).not.toContain('open-loop row(s) FAILED to copy');
      expect(loadConfigFileOnly()?.engine).toBe('pglite');
      expect(existsSync(join(home, '.gbrain', 'migrate-manifest.json'))).toBe(true);
      expect(logs.join('\n')).toMatch(/files\s+5 \(1 FAILED, 2 skipped: page soft-deleted\)/);
      expect(warns.join('\n')).toContain('WARN files: 5 (source had 6)');

      // verifyTarget reports false on files count mismatch
      const prevWarn = console.warn;
      const prevLog = console.log;
      console.warn = () => {};
      console.log = () => {};
      let okMismatch = true;
      try {
        okMismatch = await verifyTarget(pgTarget.engine, 3, 0, seeded.expectedFiles);
      } finally {
        console.warn = prevWarn;
        console.log = prevLog;
      }
      expect(okMismatch).toBe(false);

      // Clear the constraint and resume WITHOUT --force: all 7 rows land and config flips
      await pgTarget.engine.executeRaw('ALTER TABLE files DROP CONSTRAINT reject_poison_file');
      _resetCliExitVerdictForTests();
      const resumeLogs: string[] = [];
      console.log = (...a: unknown[]) => resumeLogs.push(a.join(' '));
      try {
        await runMigrateEngine(source, ['--to', 'postgres', '--url', resolvedUrl]);
      } finally {
        console.log = origLog;
      }
      expect(currentExitCode()).toBe(0);
      expect(loadConfigFileOnly()?.engine).toBe('postgres');
      expect(existsSync(join(home, '.gbrain', 'migrate-manifest.json'))).toBe(false);
      expect(resumeLogs.join('\n')).toContain('ok  files: 6 (matches source)');
      await assertMigratedFilesMatch(pgTarget.engine, seeded);
    } finally {
      console.log = origLog;
      console.error = origErr;
      console.warn = origWarn;
      if (source) await source.disconnect();
      await pgTarget.close();
      cleanup();
    }
  }, 150_000);

  test('simulated files copy failure (Postgres 16 -> PGLite) prints dedicated files heading, refuses config flip, and resumes cleanly', async () => {
    const pgSource = await pgTemplate.clone();
    const { home, cleanup } = setupHome({ engine: 'postgres', database_url: 'postgresql://unused/source' });
    const targetPath = join(home, 'target-fail.pglite');
    const origLog = console.log;
    const origErr = console.error;
    const origWarn = console.warn;
    let target: PGLiteEngine | null = null;
    try {
      const seeded = await seedRichFilesBrain(pgSource.engine);

      // Initialize target PGLite schema and add a target CHECK constraint refusing poison.bin
      target = new PGLiteEngine();
      await target.connect({ database_path: targetPath });
      await target.initSchema();
      await target.executeRaw("ALTER TABLE files ADD CONSTRAINT reject_poison_pglite CHECK (filename <> 'poison.bin')");
      await target.disconnect();
      target = null;

      const logs: string[] = [];
      const errs: string[] = [];
      const warns: string[] = [];
      console.log = (...a: unknown[]) => logs.push(a.join(' '));
      console.error = (...a: unknown[]) => errs.push(a.join(' '));
      console.warn = (...a: unknown[]) => warns.push(a.join(' '));
      try {
        await runMigrateEngine(pgSource.engine, ['--to', 'pglite', '--path', targetPath]);
      } finally {
        console.log = origLog;
        console.error = origErr;
        console.warn = origWarn;
      }

      expect(currentExitCode()).toBe(1);
      const stderr = errs.join('\n');
      expect(stderr).toContain('1 file row(s) FAILED to copy:');
      expect(stderr).toContain('reject_poison_pglite');
      expect(stderr).not.toContain('open-loop row(s) FAILED to copy');
      expect(loadConfigFileOnly()?.engine).toBe('postgres');
      expect(existsSync(join(home, '.gbrain', 'migrate-manifest.json'))).toBe(true);
      expect(logs.join('\n')).toMatch(/files\s+5 \(1 FAILED, 2 skipped: page soft-deleted\)/);
      expect(warns.join('\n')).toContain('WARN files: 5 (source had 6)');

      // Drop constraint on PGLite target and resume without --force
      target = new PGLiteEngine();
      await target.connect({ database_path: targetPath });
      await target.executeRaw('ALTER TABLE files DROP CONSTRAINT reject_poison_pglite');
      await target.disconnect();
      target = null;

      _resetCliExitVerdictForTests();
      const resumeLogs: string[] = [];
      console.log = (...a: unknown[]) => resumeLogs.push(a.join(' '));
      try {
        await runMigrateEngine(pgSource.engine, ['--to', 'pglite', '--path', targetPath]);
      } finally {
        console.log = origLog;
      }

      expect(currentExitCode()).toBe(0);
      expect(loadConfigFileOnly()?.engine).toBe('pglite');
      expect(existsSync(join(home, '.gbrain', 'migrate-manifest.json'))).toBe(false);
      expect(resumeLogs.join('\n')).toContain('ok  files: 6 (matches source)');

      target = new PGLiteEngine();
      await target.connect({ database_path: targetPath });
      await assertMigratedFilesMatch(target, seeded);
    } finally {
      console.log = origLog;
      console.error = origErr;
      console.warn = origWarn;
      if (target) await target.disconnect();
      await pgSource.close();
      cleanup();
    }
  }, 150_000);

  test('PGLite -> Postgres 16 preserves unbound live attachment across public soft-deleted slug collision and fails closed across private soft-deleted slug collision', async () => {
    const pgTargetPub = await pgTemplate.clone();
    const pgTargetPriv = await pgTemplate.clone();
    const resolveDbUrl = async (eng: PostgresEngine): Promise<string> => {
      const [{ db }] = await eng.executeRaw<{ db: string }>('SELECT current_database() AS db');
      const u = new URL(DB_URL);
      u.pathname = `/${db}`;
      return u.toString();
    };
    const origLog = console.log;
    const origErr = console.error;
    const origWarn = console.warn;

    // Part 1: cross-source soft-deleted PUBLIC page collision preserves default's live unbound attachment
    const pubHome = setupHome({ engine: 'pglite', database_path: join(tmpdir(), 'placeholder.pglite') });
    const pubSourcePath = join(pubHome.home, 'source-pub-xsrc.pglite');
    writeFileSync(join(pubHome.home, '.gbrain', 'config.json'), JSON.stringify({ ...LEGACY_EMBEDDING_CONFIG, engine: 'pglite', database_path: pubSourcePath }, null, 2));
    let pubSource: PGLiteEngine | null = null;
    try {
      const pubUrl = await resolveDbUrl(pgTargetPub.engine);
      pubSource = new PGLiteEngine();
      await pubSource.connect({ database_path: pubSourcePath });
      await pubSource.initSchema();
      await pubSource.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('beta', 'Beta', '{}'::jsonb)`);
      await pubSource.putPage('notes/index', { type: 'note', title: 'Default Live', compiled_truth: 'live', frontmatter: {} }, { sourceId: 'default' });
      await pubSource.putPage('notes/index', { type: 'note', title: 'Beta Deleted Public', compiled_truth: 'gone', frontmatter: {} }, { sourceId: 'beta' });
      const betaPubDel = (await pubSource.getPage('notes/index', { sourceId: 'beta' }))!;
      await pubSource.executeRaw(
        `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
         VALUES ('default', 'notes/index', NULL, 'a.pdf', 'notes/index/a.pdf', 'application/pdf', 100, 'sha256:xpub-a', '{}'::jsonb),
                ('default', NULL, NULL, 'b.pdf', 'unsorted/b.pdf', 'application/pdf', 50, 'sha256:xpub-b', '{}'::jsonb),
                ('beta', 'notes/index', NULL, 'beta-del.pdf', 'beta/notes/index/beta-del.pdf', 'application/pdf', 25, 'sha256:xpub-bd', '{}'::jsonb)`,
      );
      await pubSource.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [betaPubDel.id]);

      const logs: string[] = [];
      console.log = (...a: unknown[]) => logs.push(a.join(' '));
      try {
        await runMigrateEngine(pubSource, ['--to', 'postgres', '--url', pubUrl]);
      } finally {
        console.log = origLog;
      }

      expect(currentExitCode()).toBe(0);
      expect(loadConfigFileOnly()?.engine).toBe('postgres');
      expect(logs.join('\n')).toMatch(/files\s+2 \(1 skipped: page soft-deleted\)/);
      expect(logs.join('\n')).toContain('ok  files: 2 (matches source)');
      const pubTargetRows = await pgTargetPub.engine.executeRaw<{ storage_path: string }>('SELECT storage_path FROM files ORDER BY storage_path');
      expect(pubTargetRows.map((r) => r.storage_path)).toEqual(['notes/index/a.pdf', 'unsorted/b.pdf']);
    } finally {
      console.log = origLog;
      if (pubSource) await pubSource.disconnect();
      await pgTargetPub.close();
      pubHome.cleanup();
    }

    // Part 2: cross-source soft-deleted PRIVATE page collision fails closed, refuses flip, and resumes after purge
    _resetCliExitVerdictForTests();
    process.exitCode = 0;
    const privHome = setupHome({ engine: 'pglite', database_path: join(tmpdir(), 'placeholder.pglite') });
    const privSourcePath = join(privHome.home, 'source-priv-xsrc.pglite');
    writeFileSync(join(privHome.home, '.gbrain', 'config.json'), JSON.stringify({ ...LEGACY_EMBEDDING_CONFIG, engine: 'pglite', database_path: privSourcePath }, null, 2));
    let privSource: PGLiteEngine | null = null;
    try {
      const privUrl = await resolveDbUrl(pgTargetPriv.engine);
      privSource = new PGLiteEngine();
      await privSource.connect({ database_path: privSourcePath });
      await privSource.initSchema();
      await privSource.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('beta', 'Beta', '{}'::jsonb)`);
      await privSource.putPage('notes/shared', { type: 'note', title: 'Default Live', compiled_truth: 'live', frontmatter: {} }, { sourceId: 'default' });
      await privSource.putPage('notes/shared', { type: 'note', title: 'Beta Deleted Private', compiled_truth: 'secret', frontmatter: { visibility: 'private' } }, { sourceId: 'beta' });
      const betaPrivDel = (await privSource.getPage('notes/shared', { sourceId: 'beta' }))!;
      await privSource.executeRaw(
        `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
         VALUES ('default', 'notes/shared', NULL, 'guarded.pdf', 'notes/shared/guarded.pdf', 'application/pdf', 100, 'sha256:xpriv', '{}'::jsonb)`,
      );
      await privSource.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [betaPrivDel.id]);

      const logs: string[] = [];
      const errs: string[] = [];
      const warns: string[] = [];
      console.log = (...a: unknown[]) => logs.push(a.join(' '));
      console.error = (...a: unknown[]) => errs.push(a.join(' '));
      console.warn = (...a: unknown[]) => warns.push(a.join(' '));
      try {
        await runMigrateEngine(privSource, ['--to', 'postgres', '--url', privUrl]);
      } finally {
        console.log = origLog;
        console.error = origErr;
        console.warn = origWarn;
      }

      expect(currentExitCode()).toBe(1);
      expect(errs.join('\n')).toContain('target_read_guard_missing');
      expect(loadConfigFileOnly()?.engine).toBe('pglite');
      expect(warns.join('\n')).toContain('WARN files: 0 (source had 1)');
      const remoteList = await operationsByName.file_list!.handler(
        { engine: pgTargetPriv.engine, config: { engine: 'postgres' }, remote: true } as unknown as OperationContext,
        {},
      ) as Array<{ storage_path: string }>;
      expect(remoteList).toEqual([]);

      // Purge the colliding soft-deleted private page and resume cleanly without --force
      await privSource.executeRaw('DELETE FROM pages WHERE id = $1', [betaPrivDel.id]);
      _resetCliExitVerdictForTests();
      process.exitCode = 0;
      const resumeLogs: string[] = [];
      console.log = (...a: unknown[]) => resumeLogs.push(a.join(' '));
      try {
        await runMigrateEngine(privSource, ['--to', 'postgres', '--url', privUrl]);
      } finally {
        console.log = origLog;
      }
      expect(currentExitCode()).toBe(0);
      expect(loadConfigFileOnly()?.engine).toBe('postgres');
      expect(resumeLogs.join('\n')).toContain('ok  files: 1 (matches source)');
      const finalRows = await pgTargetPriv.engine.executeRaw<{ storage_path: string }>('SELECT storage_path FROM files');
      expect(finalRows.map((r) => r.storage_path)).toEqual(['notes/shared/guarded.pdf']);
    } finally {
      console.log = origLog;
      console.error = origErr;
      console.warn = origWarn;
      if (privSource) await privSource.disconnect();
      await pgTargetPriv.close();
      privHome.cleanup();
    }
  }, 150_000);

  test('Postgres 16 <-> PGLite enforces unified target_read_guard_missing, fails closed on unknown schema version and orphaned page_id, and wipes soft-deleted-only targets under --force', async () => {
    const pgTargetGuards = await pgTemplate.clone();
    const pgSourceVer = await pgTemplate.clone();
    const pgSourceOrphan = await pgTemplate.clone();
    const pgTargetForce = await pgTemplate.clone();
    const resolveDbUrl = async (eng: PostgresEngine): Promise<string> => {
      const [{ db }] = await eng.executeRaw<{ db: string }>('SELECT current_database() AS db');
      const u = new URL(DB_URL);
      u.pathname = `/${db}`;
      return u.toString();
    };
    const origLog = console.log;
    const origErr = console.error;
    const origWarn = console.warn;

    // Part A (p4/red-team#1): live access_rules + soft-deleted derived_from fail closed on PGLite -> PG16 while live visibility:private copies cleanly
    const guardHome = setupHome({ engine: 'pglite', database_path: join(tmpdir(), 'placeholder.pglite') });
    const guardSourcePath = join(guardHome.home, 'source-guards.pglite');
    writeFileSync(join(guardHome.home, '.gbrain', 'config.json'), JSON.stringify({ ...LEGACY_EMBEDDING_CONFIG, engine: 'pglite', database_path: guardSourcePath }, null, 2));
    let guardSource: PGLiteEngine | null = null;
    try {
      const guardUrl = await resolveDbUrl(pgTargetGuards.engine);
      guardSource = new PGLiteEngine();
      await guardSource.connect({ database_path: guardSourcePath });
      await guardSource.initSchema();
      await guardSource.executeRaw(`INSERT INTO access_policy_state (source_id) VALUES ('default') ON CONFLICT (source_id) DO NOTHING`);
      await guardSource.executeRaw(`INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision, covers_derived) VALUES ('default', 'hr-only', 'hr/', ARRAY['member:alice-example']::text[], 1, true)`);
      await guardSource.putPage('hr/comp', { type: 'note', title: 'HR Comp', compiled_truth: 'pay', frontmatter: {} });
      await guardSource.putPage('notes/origin-priv', { type: 'note', title: 'Origin Priv', compiled_truth: 'secret', frontmatter: { visibility: 'private' } });
      await guardSource.putPage('notes/derived-sum', { type: 'note', title: 'Summary', compiled_truth: 'sum', frontmatter: { derived_from: 'notes/origin-priv' } });
      await guardSource.putPage('notes/live-priv', { type: 'note', title: 'Live Priv', compiled_truth: 'secret', frontmatter: { visibility: 'private' } });
      const hrP = (await guardSource.getPage('hr/comp'))!;
      const origP = (await guardSource.getPage('notes/origin-priv'))!;
      const sumP = (await guardSource.getPage('notes/derived-sum'))!;
      const privP = (await guardSource.getPage('notes/live-priv'))!;
      await guardSource.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [origP.id]);
      await guardSource.executeRaw(
        `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
         VALUES ('default', 'hr/comp', $1, 'comp.pdf', 'hr/comp/comp.pdf', 'application/pdf', 100, 'sha256:pghr', '{}'::jsonb),
                ('default', 'notes/derived-sum', $2, 'sum.pdf', 'notes/derived-sum/sum.pdf', 'application/pdf', 100, 'sha256:pgsum', '{}'::jsonb),
                ('default', 'notes/live-priv', $3, 'priv.pdf', 'notes/live-priv/priv.pdf', 'application/pdf', 100, 'sha256:pgpriv', '{}'::jsonb)`,
        [hrP.id, sumP.id, privP.id],
      );

      const errs: string[] = [];
      const warns: string[] = [];
      console.log = () => {};
      console.error = (...a: unknown[]) => errs.push(a.join(' '));
      console.warn = (...a: unknown[]) => warns.push(a.join(' '));
      try {
        await refusedThenFilesStep(guardSource, pgTargetGuards.engine, () => runMigrateEngine(guardSource!, ['--to', 'postgres', '--url', guardUrl]));
      } finally {
        console.log = origLog;
        console.error = origErr;
        console.warn = origWarn;
      }
      expect(currentExitCode()).toBe(1);
      expect(loadConfigFileOnly()?.engine).toBe('pglite');
      expect(errs.join('\n')).toContain('2 file row(s) FAILED to copy:');
      expect(errs.join('\n')).toContain('target_read_guard_missing');
      expect(warns.join('\n')).toContain('WARN files: 1 (source had 3)');
      const pgFiles = await pgTargetGuards.engine.executeRaw<{ storage_path: string }>('SELECT storage_path FROM files ORDER BY storage_path');
      expect(pgFiles.map((r) => r.storage_path)).toEqual(['notes/live-priv/priv.pdf']);
      const remoteList = await operationsByName.file_list!.handler(
        { engine: pgTargetGuards.engine, config: { engine: 'postgres' }, remote: true } as unknown as OperationContext,
        {},
      ) as Array<{ storage_path: string }>;
      expect(remoteList).toEqual([]);
    } finally {
      console.log = origLog;
      console.error = origErr;
      console.warn = origWarn;
      if (guardSource) await guardSource.disconnect();
      await pgTargetGuards.close();
      guardHome.cleanup();
    }

    // Part B (p4/targeted#1): Postgres 16 -> PGLite with unreadable source schema version fails closed on owner_only collision
    let verTarget: PGLiteEngine | null = null;
    try {
      await pgSourceVer.engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('beta', 'Messages', '{"kind":"imessage"}'::jsonb)`);
      await pgSourceVer.engine.putPage('notes/imsg-pg', { type: 'note', title: 'Def Live', compiled_truth: 'ok', frontmatter: {} }, { sourceId: 'default' });
      await pgSourceVer.engine.putPage('notes/imsg-pg', { type: 'note', title: 'Beta Imsg', compiled_truth: 'secret', frontmatter: {} }, { sourceId: 'beta' });
      const bDel = (await pgSourceVer.engine.getPage('notes/imsg-pg', { sourceId: 'beta' }))!;
      await pgSourceVer.engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [bDel.id]);
      await pgSourceVer.engine.executeRaw(
        `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
         VALUES ('default', 'notes/imsg-pg', NULL, 'imsg.pdf', 'notes/imsg-pg/imsg.pdf', 'application/pdf', 10, 'sha256:pgimsg', '{}'::jsonb)`,
      );
      verTarget = new PGLiteEngine();
      await verTarget.connect({});
      await verTarget.initSchema();
      await verTarget.putPage('notes/imsg-pg', { type: 'note', title: 'Def Live', compiled_truth: 'ok', frontmatter: {} }, { sourceId: 'default' });

      const unknownVerPg = {
        executeRaw: pgSourceVer.engine.executeRaw.bind(pgSourceVer.engine),
        getConfig: async (k: string) => (k === 'version' ? Promise.reject(new Error('timeout')) : pgSourceVer.engine.getConfig(k)),
      } as unknown as BrainEngine;
      const resVer = await copyMigrationFiles(unknownVerPg, verTarget);
      expect(resVer.copied).toBe(0);
      expect(resVer.failed).toHaveLength(1);
      expect(resVer.failed[0]!.code).toBe('target_read_guard_missing');
      const remoteVer = await operationsByName.file_list!.handler(
        { engine: verTarget, config: { engine: 'pglite' }, remote: true } as unknown as OperationContext,
        {},
      ) as Array<{ storage_path: string }>;
      expect(remoteVer).toEqual([]);
    } finally {
      if (verTarget) await verTarget.disconnect();
      await pgSourceVer.close();
    }

    // Part C (p4/targeted#2): Postgres 16 -> PGLite with orphaned files.page_id fails closed and blocks config flip
    _resetCliExitVerdictForTests();
    process.exitCode = 0;
    const orphanHome = setupHome({ engine: 'postgres', database_url: 'postgresql://unused/source' });
    const orphanTargetPath = join(orphanHome.home, 'target-orphan.pglite');
    try {
      await pgSourceOrphan.engine.executeRaw('ALTER TABLE files DROP CONSTRAINT IF EXISTS files_page_id_fkey');
      await pgSourceOrphan.engine.executeRaw(
        `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
         VALUES ('default', 'notes/orphan', 999999, 'orphan.pdf', 'notes/orphan/orphan.pdf', 'application/pdf', 42, 'sha256:pgorph', '{}'::jsonb)`,
      );
      expect(await countMigrationFiles(pgSourceOrphan.engine)).toBe(1);

      const errs: string[] = [];
      const warns: string[] = [];
      console.log = () => {};
      console.error = (...a: unknown[]) => errs.push(a.join(' '));
      console.warn = (...a: unknown[]) => warns.push(a.join(' '));
      try {
        await runMigrateEngine(pgSourceOrphan.engine, ['--to', 'pglite', '--path', orphanTargetPath]);
      } finally {
        console.log = origLog;
        console.error = origErr;
        console.warn = origWarn;
      }
      expect(currentExitCode()).toBe(1);
      expect(loadConfigFileOnly()?.engine).toBe('postgres');
      expect(errs.join('\n')).toContain('missing_target_page');
      expect(warns.join('\n')).toContain('WARN files: 0 (source had 1)');
    } finally {
      console.log = origLog;
      console.error = origErr;
      console.warn = origWarn;
      await pgSourceOrphan.close();
      orphanHome.cleanup();
    }

    // Part D (p4/red-team#3): --force wipes a soft-deleted-only target page on Postgres 16 so migrated unbound file stays live and matches parity
    _resetCliExitVerdictForTests();
    process.exitCode = 0;
    const forceHome = setupHome({ engine: 'pglite', database_path: join(tmpdir(), 'placeholder.pglite') });
    const forceSourcePath = join(forceHome.home, 'source-force.pglite');
    writeFileSync(join(forceHome.home, '.gbrain', 'config.json'), JSON.stringify({ ...LEGACY_EMBEDDING_CONFIG, engine: 'pglite', database_path: forceSourcePath }, null, 2));
    let forceSource: PGLiteEngine | null = null;
    try {
      const forceUrl = await resolveDbUrl(pgTargetForce.engine);
      // Seed target PG16 with 0 live pages, 1 soft-deleted private page, and 1 stale file row
      await pgTargetForce.engine.putPage('notes/ghost', { type: 'note', title: 'Ghost', compiled_truth: 'old', frontmatter: { visibility: 'private' } });
      const ghost = (await pgTargetForce.engine.getPage('notes/ghost'))!;
      await pgTargetForce.engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [ghost.id]);
      await pgTargetForce.engine.upsertFile({
        source_id: 'default', page_slug: 'notes/ghost', filename: 'stale.pdf',
        storage_path: 'notes/ghost/stale.pdf', mime_type: 'application/pdf', size_bytes: 5, content_hash: 'sha256:stale-g', metadata: {},
      });
      expect((await pgTargetForce.engine.getStats()).page_count).toBe(0);

      forceSource = new PGLiteEngine();
      await forceSource.connect({ database_path: forceSourcePath });
      await forceSource.initSchema();
      await forceSource.executeRaw(
        `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
         VALUES ('default', 'notes/ghost', NULL, 'fresh.pdf', 'notes/ghost/fresh.pdf', 'application/pdf', 20, 'sha256:fresh-g', '{}'::jsonb)`,
      );

      const logs: string[] = [];
      console.log = (...a: unknown[]) => logs.push(a.join(' '));
      try {
        await runMigrateEngine(forceSource, ['--to', 'postgres', '--url', forceUrl, '--force']);
      } finally {
        console.log = origLog;
      }
      expect(currentExitCode()).toBe(0);
      expect(loadConfigFileOnly()?.engine).toBe('postgres');
      expect(logs.join('\n')).toContain('ok  files: 1 (matches source)');
      const remoteForce = await operationsByName.file_list!.handler(
        { engine: pgTargetForce.engine, config: { engine: 'postgres' }, remote: true } as unknown as OperationContext,
        {},
      ) as Array<{ storage_path: string }>;
      expect(remoteForce.map((r) => r.storage_path)).toEqual(['notes/ghost/fresh.pdf']);
    } finally {
      console.log = origLog;
      if (forceSource) await forceSource.disconnect();
      await pgTargetForce.close();
      forceHome.cleanup();
    }
  }, 150_000);

  test('p5 blockers on real Postgres 16 -> PGLite: refuses masked mandatory guards (visibility:private/broader readable_by + access_rules/soft-deleted collision) and preserves honor_aliases=false without leaking chronicle events or breaking aliased pages', async () => {
    const pgMasked = await pgTemplate.clone();
    const pgAlias = await pgTemplate.clone();
    const origLog = console.log;
    const origErr = console.error;
    const origWarn = console.warn;

    // Part A (p5/targeted#1 + p5/specialist-batched#2): masked mandatory guards on real PG16
    const maskedHome = setupHome({ engine: 'postgres', database_url: 'postgresql://unused/source' });
    const maskedTargetPath = join(maskedHome.home, 'target-p5-masked.pglite');
    try {
      await pgMasked.engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('other', 'Other', '{}'::jsonb)");
      await pgMasked.engine.executeRaw("INSERT INTO access_policy_state (source_id) VALUES ('default') ON CONFLICT (source_id) DO NOTHING");
      await pgMasked.engine.executeRaw(
        "INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision, covers_derived) VALUES ('default', 'hr-alice', 'hr/', ARRAY['member:alice-example']::text[], 1, true)",
      );
      await pgMasked.engine.putPage('hr/comp', { type: 'note', title: 'HR Comp', compiled_truth: 'pay', frontmatter: { visibility: 'private' } });
      await pgMasked.engine.putPage('hr/review', { type: 'note', title: 'HR Review', compiled_truth: 'rev', frontmatter: { readable_by: ['member:alice-example', 'member:bob-example'] } });
      await pgMasked.engine.putPage('shared/col', { type: 'note', title: 'Live Priv', compiled_truth: 'a', frontmatter: { visibility: 'private' } }, { sourceId: 'default' });
      await pgMasked.engine.putPage('shared/col', { type: 'note', title: 'Del Readers', compiled_truth: 'b', frontmatter: { readable_by: ['member:alice-example'] } }, { sourceId: 'other' });
      await pgMasked.engine.putPage('notes/live-priv', { type: 'note', title: 'Clean Priv', compiled_truth: 'ok', frontmatter: { visibility: 'private' } });

      const pComp = (await pgMasked.engine.getPage('hr/comp'))!;
      const pRev = (await pgMasked.engine.getPage('hr/review'))!;
      const pColLive = (await pgMasked.engine.getPage('shared/col', { sourceId: 'default' }))!;
      const pColDel = (await pgMasked.engine.getPage('shared/col', { sourceId: 'other' }))!;
      const pClean = (await pgMasked.engine.getPage('notes/live-priv'))!;
      await pgMasked.engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [pColDel.id]);

      await pgMasked.engine.executeRaw(
        `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
         VALUES ('default', 'hr/comp', $1, 'sal.pdf', 'hr/comp/sal.pdf', 'application/pdf', 10, 'sha256:pg5a', '{}'::jsonb),
                ('default', 'hr/review', $2, 'rev.pdf', 'hr/review/rev.pdf', 'application/pdf', 10, 'sha256:pg5b', '{}'::jsonb),
                ('default', 'shared/col', $3, 'col.pdf', 'shared/col/col.pdf', 'application/pdf', 10, 'sha256:pg5c', '{}'::jsonb),
                ('default', 'notes/live-priv', $4, 'ok.pdf', 'notes/live-priv/ok.pdf', 'application/pdf', 10, 'sha256:pg5d', '{}'::jsonb)`,
        [pComp.id, pRev.id, pColLive.id, pClean.id],
      );

      const errs: string[] = [];
      console.log = () => {};
      console.error = (...a: unknown[]) => errs.push(a.join(' '));
      console.warn = () => {};
      try {
        await refusedThenFilesStepAt(pgMasked.engine, maskedTargetPath, () => runMigrateEngine(pgMasked.engine, ['--to', 'pglite', '--path', maskedTargetPath]));
      } finally {
        console.log = origLog;
        console.error = origErr;
        console.warn = origWarn;
      }
      expect(currentExitCode()).toBe(1);
      expect(loadConfigFileOnly()?.engine).toBe('postgres');
      expect(errs.join('\n')).toContain('3 file row(s) FAILED to copy:');
      expect(errs.join('\n')).toContain('target_read_guard_missing');

      const tgt = new PGLiteEngine();
      await tgt.connect({ database_path: maskedTargetPath });
      try {
        const rows = await tgt.executeRaw<{ storage_path: string }>('SELECT storage_path FROM files ORDER BY storage_path');
        expect(rows.map((r) => r.storage_path)).toEqual(['notes/live-priv/ok.pdf']);
        const bobFiles = await withCallerAccess(
          { identity: ['member:bob-example'], privateReadableSources: ['default'], hidePrivate: true, restricted: true, owner: false, liveFolderCoverage: true },
          () => operationsByName.file_list!.handler({ engine: tgt, config: { engine: 'pglite' }, remote: true } as unknown as OperationContext, {}) as Promise<Array<{ storage_path: string }>>,
        );
        // bob has privateReadableSources:['default'] so notes/live-priv is allowed (matching source), while all 3 masked mandatory-guard files were never copied!
        expect(bobFiles.map((r) => r.storage_path)).toEqual(['notes/live-priv/ok.pdf']);
      } finally {
        await tgt.disconnect();
      }
    } finally {
      console.log = origLog;
      console.error = origErr;
      console.warn = origWarn;
      await pgMasked.close();
      maskedHome.cleanup();
    }

    // Part B (p5/targeted#2 + p5/specialist-batched#1): visibility.honor_aliases='false' on real PG16
    _resetCliExitVerdictForTests();
    __resetPrivateVisibilityCacheForTests();
    process.exitCode = 0;
    const aliasHome = setupHome({ engine: 'postgres', database_url: 'postgresql://unused/source' });
    const aliasTargetPath = join(aliasHome.home, 'target-p5-alias.pglite');
    try {
      await pgAlias.engine.setConfig('visibility.honor_aliases', 'false');
      await pgAlias.engine.executeRaw("INSERT INTO access_policy_state (source_id) VALUES ('default') ON CONFLICT (source_id) DO NOTHING");
      await pgAlias.engine.executeRaw(
        "INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision, covers_derived) VALUES ('default', 'ev-only', 'events/ruled/', ARRAY['member:alice-example']::text[], 1, true)",
      );
      await pgAlias.engine.putPage('meetings/m1', { type: 'note', title: 'M1', compiled_truth: 'ok', frontmatter: { access: 'restricted' } });
      await pgAlias.engine.putPage('notes/priv-orig', { type: 'note', title: 'Priv Orig', compiled_truth: 'secret', frontmatter: { visibility: 'private' } });
      const privOrig = (await pgAlias.engine.getPage('notes/priv-orig'))!;
      await pgAlias.engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [privOrig.id]);

      await pgAlias.engine.putPage('events/ruled/e1', {
        type: 'event', title: 'E1', compiled_truth: 'ev',
        frontmatter: { visibility: 'world', captured_via: 'life-chronicle:1', event: { depth: 'meetings/m1' } },
      });
      await pgAlias.engine.putPage('events/e2', {
        type: 'event', title: 'E2', compiled_truth: 'ev2',
        frontmatter: { visibility: 'world', captured_via: 'life-chronicle:1', event: { depth: 'meetings/m1' }, derived_from: 'notes/priv-orig' },
      });
      await pgAlias.engine.putPage('notes/public-aliased', {
        type: 'note', title: 'Pub Alias', compiled_truth: 'pub', frontmatter: { access: 'restricted' },
      });
      await pgAlias.engine.putPage('notes/guarded-aliased', {
        type: 'note', title: 'Guard Alias', compiled_truth: 'sec',
        frontmatter: { access: 'restricted', readable_by: ['member:alice-example'] },
      });

      const pE1 = (await pgAlias.engine.getPage('events/ruled/e1'))!;
      const pE2 = (await pgAlias.engine.getPage('events/e2'))!;
      const pPub = (await pgAlias.engine.getPage('notes/public-aliased'))!;
      const pGuard = (await pgAlias.engine.getPage('notes/guarded-aliased'))!;

      await pgAlias.engine.executeRaw(
        `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
         VALUES ('default', 'events/ruled/e1', $1, 'rec1.mp3', 'events/ruled/e1/rec1.mp3', 'audio/mpeg', 10, 'sha256:pge1', '{}'::jsonb),
                ('default', 'events/e2', $2, 'rec2.mp3', 'events/e2/rec2.mp3', 'audio/mpeg', 10, 'sha256:pge2', '{}'::jsonb),
                ('default', 'notes/public-aliased', $3, 'pub.pdf', 'notes/public-aliased/pub.pdf', 'application/pdf', 10, 'sha256:pgpa', '{}'::jsonb),
                ('default', 'notes/guarded-aliased', $4, 'guard.pdf', 'notes/guarded-aliased/guard.pdf', 'application/pdf', 10, 'sha256:pgga', '{}'::jsonb)`,
        [pE1.id, pE2.id, pPub.id, pGuard.id],
      );

      expect(__aliasPolicyEngineCountForTests()).toBe(0);
      const errs1: string[] = [];
      console.log = () => {};
      console.error = (...a: unknown[]) => errs1.push(a.join(' '));
      console.warn = () => {};
      try {
        await refusedThenFilesStepAt(pgAlias.engine, aliasTargetPath, () => runMigrateEngine(pgAlias.engine, ['--to', 'pglite', '--path', aliasTargetPath]));
      } finally {
        console.log = origLog;
        console.error = origErr;
        console.warn = origWarn;
      }
      expect(__aliasPolicyEngineCountForTests()).toBe(0);
      expect(currentExitCode()).toBe(1);
      expect(loadConfigFileOnly()?.engine).toBe('postgres');
      expect(errs1.join('\n')).toContain('2 file row(s) FAILED to copy:');
      expect(errs1.join('\n')).toContain('target_read_guard_missing');

      const tgt1 = new PGLiteEngine();
      await tgt1.connect({ database_path: aliasTargetPath });
      try {
        expect(await tgt1.getConfig('visibility.honor_aliases')).toBe('false');
        const rows1 = await tgt1.executeRaw<{ storage_path: string }>('SELECT storage_path FROM files ORDER BY storage_path');
        expect(rows1.map((r) => r.storage_path)).toEqual(['notes/guarded-aliased/guard.pdf', 'notes/public-aliased/pub.pdf']);
        const remote1 = await operationsByName.file_list!.handler(
          { engine: tgt1, config: { engine: 'pglite' }, remote: true } as unknown as OperationContext,
          {},
        ) as Array<{ storage_path: string }>;
        expect(remote1.map((r) => r.storage_path)).toEqual(['notes/public-aliased/pub.pdf']);
      } finally {
        await tgt1.disconnect();
      }

      // Now remove the 2 unmigrated-guard event attachments and the folder rule with its page, and move (target ALREADY has visibility.honor_aliases='false')
      await pgAlias.engine.executeRaw("DELETE FROM files WHERE page_slug IN ('events/ruled/e1', 'events/e2')");
      await pgAlias.engine.executeRaw('DELETE FROM access_rules');
      await pgAlias.engine.executeRaw("DELETE FROM pages WHERE slug = 'events/ruled/e1'");
      _resetCliExitVerdictForTests();
      __resetPrivateVisibilityCacheForTests();
      process.exitCode = 0;
      const logs2: string[] = [];
      console.log = (...a: unknown[]) => logs2.push(a.join(' '));
      console.error = () => {};
      console.warn = () => {};
      try {
        await runMigrateEngine(pgAlias.engine, ['--to', 'pglite', '--path', aliasTargetPath, '--force']);
      } finally {
        console.log = origLog;
        console.error = origErr;
        console.warn = origWarn;
      }
      expect(currentExitCode()).toBe(0);
      expect(loadConfigFileOnly()?.engine).toBe('pglite');
      expect(logs2.join('\n')).toContain('ok  files: 2 (matches source)');
    } finally {
      console.log = origLog;
      console.error = origErr;
      console.warn = origWarn;
      await pgAlias.close();
      aliasHome.cleanup();
    }
  }, 150_000);

  test('p6 blockers on real Postgres 16 -> PGLite: enforces labelledOnly collisions, DB-only policy parity under GBRAIN_REMOTE_PRIVATE_PAGES=1 / stale target access.owner_member, and v282 fail-closed', async () => {
    const pgP6 = await pgTemplate.clone();
    const tgt = new PGLiteEngine();
    await tgt.connect({});
    await tgt.initSchema();
    try {
      await pgP6.engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('other', 'Other', '{}'::jsonb), ('imessage', 'iMessage', '{"kind":"imessage"}'::jsonb)`);
      await tgt.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('other', 'Other', '{}'::jsonb), ('imessage', 'iMessage', '{"kind":"imessage"}'::jsonb)`);

      // Part 1: labelledOnly unbound soft-deleted collision + bound missing live unlabelled sibling
      await pgP6.engine.putPage('notes/p6-soft', { type: 'note', title: 'Soft', compiled_truth: 'ok', frontmatter: {} }, { sourceId: 'other' });
      await pgP6.engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = 'other' AND slug = 'notes/p6-soft'`);
      await pgP6.engine.putPage('notes/p6-sib', { type: 'note', title: 'Labelled', compiled_truth: 'ok', frontmatter: { readable_by: ['alice-example'] } });
      await pgP6.engine.putPage('notes/p6-sib', { type: 'note', title: 'Unlabelled', compiled_truth: 'ok', frontmatter: {} }, { sourceId: 'other' });
      const sibPage = (await pgP6.engine.getPage('notes/p6-sib'))!;
      await tgt.putPage('notes/p6-sib', { type: 'note', title: 'Labelled', compiled_truth: 'ok', frontmatter: { readable_by: ['alice-example'] } });
      await pgP6.engine.executeRaw(
        `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, size_bytes, content_hash, metadata)
         VALUES ('default', 'notes/p6-soft', NULL, 'u.pdf', 'notes/p6-soft/u.pdf', 10, 'sha256:pg6a', '{}'::jsonb),
                ('default', 'notes/p6-sib', $1, 'b.pdf', 'notes/p6-sib/b.pdf', 10, 'sha256:pg6b', '{}'::jsonb)`,
        [sibPage.id],
      );

      const res1 = await copyMigrationFiles(pgP6.engine, tgt);
      expect(res1.copied).toBe(0);
      expect(res1.failed.map((f) => f.code).sort()).toEqual(['missing_target_page', 'target_read_guard_missing']);

      // Part 2: GBRAIN_REMOTE_PRIVATE_PAGES=1 + stale target search.remote_private_pages='visible' & access.owner_member
      await pgP6.engine.executeRaw('DELETE FROM files');
      await pgP6.engine.putPage('notes/p6-priv', { type: 'note', title: 'Priv', compiled_truth: 's', frontmatter: { visibility: 'private' } });
      await pgP6.engine.putPage('messages/p6-im', { type: 'note', title: 'IM', compiled_truth: 'dm', frontmatter: {} }, { sourceId: 'imessage' });
      const privPg = (await pgP6.engine.getPage('notes/p6-priv'))!;
      const imPg = (await pgP6.engine.getPage('messages/p6-im', { sourceId: 'imessage' }))!;
      await tgt.putPage('notes/p6-priv', { type: 'note', title: 'Priv', compiled_truth: 's', frontmatter: { visibility: 'private' } });
      await tgt.putPage('messages/p6-im', { type: 'note', title: 'IM', compiled_truth: 'dm', frontmatter: {} }, { sourceId: 'imessage' });
      await pgP6.engine.executeRaw(
        `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, size_bytes, content_hash, metadata)
         VALUES ('default', 'notes/p6-priv', $1, 'p.pdf', 'notes/p6-priv/p.pdf', 10, 'sha256:pg6c', '{}'::jsonb),
                ('imessage', 'messages/p6-im', $2, 'im.pdf', 'messages/p6-im/im.pdf', 10, 'sha256:pg6d', '{}'::jsonb)`,
        [privPg.id, imPg.id],
      );

      await tgt.setConfig('search.remote_private_pages', 'visible');
      const prevEnv = process.env.GBRAIN_REMOTE_PRIVATE_PAGES;
      process.env.GBRAIN_REMOTE_PRIVATE_PAGES = '1';
      try {
        const resEnv = await copyMigrationFiles(pgP6.engine, tgt);
        expect(resEnv.copied).toBe(0);
        expect(resEnv.failed).toHaveLength(2);
        expect(resEnv.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);
      } finally {
        if (prevEnv === undefined) delete process.env.GBRAIN_REMOTE_PRIVATE_PAGES;
        else process.env.GBRAIN_REMOTE_PRIVATE_PAGES = prevEnv;
      }

      await tgt.executeRaw("DELETE FROM config WHERE key = 'search.remote_private_pages'");
      await tgt.setConfig('access.owner_member', 'alice-example');
      const resOwner = await copyMigrationFiles(pgP6.engine, tgt);
      expect(resOwner.copied).toBe(0);
      expect(resOwner.failed).toHaveLength(2);
      expect(resOwner.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);

      // Clean target policy config -> succeeds cleanly
      await tgt.executeRaw("DELETE FROM config WHERE key = 'access.owner_member'");
      const resOk = await copyMigrationFiles(pgP6.engine, tgt);
      expect(resOk.copied).toBe(2);
      expect(resOk.failed).toEqual([]);

      // Part 3: un-upgraded v282 Postgres source (page_readers present, folder_rule_ids absent, version=282)
      await pgP6.engine.executeRaw('DELETE FROM files');
      await pgP6.engine.putPage('notes/p6-orig', { type: 'note', title: 'Orig', compiled_truth: 'o', frontmatter: { readable_by: ['bob-example'] } });
      await pgP6.engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = 'notes/p6-orig'`);
      await pgP6.engine.putPage('atoms/p6-derived', {
        type: 'atom',
        title: 'Derived',
        compiled_truth: 'd',
        frontmatter: { visibility: 'private', derived_from: ['notes/p6-orig'] },
      });
      await pgP6.engine.putPage('notes/p6-unrep', {
        type: 'note',
        title: 'Unrep',
        compiled_truth: 'u',
        frontmatter: { readable_by: ['alice-example'] },
      });
      await pgP6.engine.executeRaw(`ALTER TABLE pages DISABLE TRIGGER USER`);
      await pgP6.engine.executeRaw(`UPDATE pages SET page_readers = NULL WHERE slug = 'notes/p6-unrep'`);
      await pgP6.engine.executeRaw(`ALTER TABLE pages ENABLE TRIGGER USER`);
      await pgP6.engine.executeRaw(`ALTER TABLE pages DROP COLUMN folder_rule_ids CASCADE`);
      await pgP6.engine.executeRaw(`UPDATE config SET value = '282' WHERE key = 'version'`);
      const derPg = (await pgP6.engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'atoms/p6-derived'`))[0]!;
      const unrPg = (await pgP6.engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'notes/p6-unrep'`))[0]!;
      await pgP6.engine.executeRaw(
        `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, size_bytes, content_hash, metadata)
         VALUES ('default', 'atoms/p6-derived', $1, 'd.pdf', 'atoms/p6-derived/d.pdf', 10, 'sha256:pg6e', '{}'::jsonb),
                ('default', 'notes/p6-unrep', $2, 'u.pdf', 'notes/p6-unrep/u.pdf', 10, 'sha256:pg6f', '{}'::jsonb)`,
        [derPg.id, unrPg.id],
      );
      await tgt.putPage('atoms/p6-derived', {
        type: 'atom',
        title: 'Derived',
        compiled_truth: 'd',
        frontmatter: { visibility: 'private', derived_from: ['notes/p6-orig'] },
      });
      await tgt.putPage('notes/p6-unrep', {
        type: 'note',
        title: 'Unrep',
        compiled_truth: 'u',
        frontmatter: { readable_by: ['alice-example'] },
      });

      const resV282 = await copyMigrationFiles(pgP6.engine, tgt);
      expect(resV282.copied).toBe(0);
      expect(resV282.failed).toHaveLength(2);
      expect(resV282.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);
    } finally {
      await tgt.disconnect();
      await pgP6.close();
    }
  }, 150_000);

  test('p7/p8 policy & schema floor on real Postgres 16 -> PGLite: allows trigger-stamped access.restrictions_present=1 + sticky serves_since + search.remote_page_cap on v359 single-user brains, refuses multi-member/stale target access_members and pre-v285 pages', async () => {
    const pgP7 = await pgTemplate.clone();
    const tgt = new PGLiteEngine();
    await tgt.connect({});
    await tgt.initSchema();
    try {
      await pgP7.engine.putPage('notes/p7-doc', { type: 'note', title: 'Doc', compiled_truth: 'ok', frontmatter: {} });
      await pgP7.engine.putPage('notes/p7-rb', { type: 'note', title: 'RB', compiled_truth: 'ok', frontmatter: { readable_by: ['alice-example'] } });
      const docPg = (await pgP7.engine.getPage('notes/p7-doc'))!;
      const rbPg = (await pgP7.engine.getPage('notes/p7-rb'))!;
      await tgt.putPage('notes/p7-doc', { type: 'note', title: 'Doc', compiled_truth: 'ok', frontmatter: {} });
      await tgt.putPage('notes/p7-rb', { type: 'note', title: 'RB', compiled_truth: 'ok', frontmatter: { readable_by: ['alice-example'] } });
      await pgP7.engine.executeRaw(
        `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, size_bytes, content_hash, metadata)
         VALUES ('default', 'notes/p7-doc', $1, 'doc.pdf', 'notes/p7-doc/doc.pdf', 10, 'sha256:pg7a', '{}'::jsonb),
                ('default', 'notes/p7-rb', $2, 'rb.pdf', 'notes/p7-rb/rb.pdf', 10, 'sha256:pg7r', '{}'::jsonb)`,
        [docPg.id, rbPg.id],
      );

      // Multi-member PG16 source (2 access_members -> serves_derived='several', or explicit access.serves='several') -> refuses all files
      await pgP7.engine.executeRaw(`INSERT INTO access_members (id, display_name) VALUES ('alice-example', 'Alice'), ('bob-example', 'Bob')`);
      expect(await pgP7.engine.getConfig('access.serves_derived')).toBe('several');
      const resNoExplicit = await copyMigrationFiles(pgP7.engine, tgt);
      expect(resNoExplicit.copied).toBe(0);
      expect(resNoExplicit.failed).toHaveLength(2);
      expect(resNoExplicit.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);

      await pgP7.engine.setConfig('access.serves', 'several');
      const resExp = await copyMigrationFiles(pgP7.engine, tgt);
      expect(resExp.copied).toBe(0);
      expect(resExp.failed).toHaveLength(2);

      // Clean single-user PG16 source -> succeeds onto target with trigger-stamped access.restrictions_present='1', sticky serves_since/serves_derived='one', and search.remote_page_cap='50'
      await pgP7.engine.executeRaw('DELETE FROM access_members');
      await pgP7.engine.executeRaw("DELETE FROM config WHERE key IN ('access.serves', 'access.serves_derived', 'access.serves_since')");
      await tgt.setConfig('access.serves_derived', 'one');
      await tgt.setConfig('access.serves_since', '2026-12-21T00:00:00.000Z');
      expect(await tgt.getConfig('access.restrictions_present')).toBe('1');
      await pgP7.engine.setConfig('search.remote_page_cap', '50');
      await tgt.setConfig('search.remote_page_cap', '50');
      const resSingle = await copyMigrationFiles(pgP7.engine, tgt);
      expect(resSingle.copied).toBe(2);
      expect(resSingle.failed).toEqual([]);

      // Stale enabled access_members on reused target -> refuses
      await tgt.executeRaw(`INSERT INTO access_members (id, display_name) VALUES ('stale-member', 'Stale')`);
      const resStaleTgt = await copyMigrationFiles(pgP7.engine, tgt);
      expect(resStaleTgt.copied).toBe(0);
      expect(resStaleTgt.failed).toHaveLength(2);
      await tgt.executeRaw('DELETE FROM access_members');

      // Pre-v285 PG16 schema -> refuses all page-linked files
      await pgP7.engine.executeRaw('ALTER TABLE pages DROP COLUMN folder_rule_ids CASCADE');
      await pgP7.engine.executeRaw('ALTER TABLE pages DROP COLUMN page_readers CASCADE');
      await pgP7.engine.executeRaw("UPDATE config SET value = '250' WHERE key = 'version'");
      const resPre285 = await copyMigrationFiles(pgP7.engine, tgt);
      expect(resPre285.copied).toBe(0);
      expect(resPre285.failed).toHaveLength(2);
      expect(resPre285.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);
    } finally {
      await tgt.disconnect();
      await pgP7.close();
    }
  }, 150_000);

  test('p8 consolidation on real Postgres 16 -> PGLite: whole-brain gate refuses all files (including unsorted) on enabled access_members or serves.several, and pre-v285 pages schema fails closed', async () => {
    const pgP8 = await pgTemplate.clone();
    const tgt = new PGLiteEngine();
    await tgt.connect({});
    await tgt.initSchema();
    try {
      await pgP8.engine.putPage('notes/p8-plan', { type: 'note', title: 'Plan', compiled_truth: 'internal', frontmatter: { visibility: 'world' } });
      const planPg = (await pgP8.engine.getPage('notes/p8-plan'))!;
      await tgt.putPage('notes/p8-plan', { type: 'note', title: 'Plan', compiled_truth: 'internal', frontmatter: { visibility: 'world' } });
      await pgP8.engine.executeRaw(
        `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, size_bytes, content_hash, metadata)
         VALUES ('default', NULL, NULL, 'payroll.pdf', 'unsorted/payroll.pdf', 10, 'sha256:pg8a', '{}'::jsonb),
                ('default', 'notes/p8-plan', $1, 'roadmap.pdf', 'notes/p8-plan/roadmap.pdf', 42, 'sha256:pg8b', '{}'::jsonb)`,
        [planPg.id],
      );

      // 1 enabled labelled_only=true member -> refuses ALL files (including unsorted)
      await pgP8.engine.executeRaw(`INSERT INTO access_members (id, display_name, labelled_only) VALUES ('bot-guest', 'Guest Bot', true)`);
      await pgP8.engine.setConfig('mcp.stdio_member', 'bot-guest');
      const resMember = await copyMigrationFiles(pgP8.engine, tgt);
      expect(resMember.copied).toBe(0);
      expect(resMember.failed).toHaveLength(2);
      expect(resMember.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);

      // explicit access.serves='several' without access.serves_since -> refuses ALL files (including unsorted)
      await pgP8.engine.executeRaw('DELETE FROM access_members');
      await pgP8.engine.executeRaw("DELETE FROM config WHERE key = 'mcp.stdio_member'");
      await pgP8.engine.setConfig('access.serves', 'several');
      await pgP8.engine.executeRaw("DELETE FROM config WHERE key = 'access.serves_since'");
      const resServes = await copyMigrationFiles(pgP8.engine, tgt);
      expect(resServes.copied).toBe(0);
      expect(resServes.failed).toHaveLength(2);
      expect(resServes.failed.every((f) => f.code === 'target_read_guard_missing')).toBe(true);

      // Clean single-user source -> copies cleanly even onto target with sticky access.restrictions_present='1', serves_since, serves_derived='one', and matching search.remote_page_cap='50'
      await pgP8.engine.executeRaw("DELETE FROM config WHERE key LIKE 'access.%'");
      await pgP8.engine.setConfig('search.remote_page_cap', '50');
      await tgt.setConfig('search.remote_page_cap', '50');
      await tgt.setConfig('access.restrictions_present', '1');
      await tgt.setConfig('access.serves_derived', 'one');
      await tgt.setConfig('access.serves_since', '2026-12-21T00:00:00.000Z');
      const resClean = await copyMigrationFiles(pgP8.engine, tgt);
      expect(resClean.copied).toBe(2);
      expect(resClean.failed).toEqual([]);

      // Pre-v285 PG16 source (dropped page_readers/folder_rule_ids, version=250) -> fails closed on page-linked files
      await pgP8.engine.executeRaw('ALTER TABLE pages DROP COLUMN folder_rule_ids CASCADE');
      await pgP8.engine.executeRaw('ALTER TABLE pages DROP COLUMN page_readers CASCADE');
      await pgP8.engine.executeRaw("UPDATE config SET value = '250' WHERE key = 'version'");
      const resPre285 = await copyMigrationFiles(pgP8.engine, tgt);
      expect(resPre285.copied).toBe(1); // unsorted file still copies on clean single-user brain
      expect(resPre285.failed).toHaveLength(1);
      expect(resPre285.failed[0]!.code).toBe('target_read_guard_missing');
    } finally {
      await tgt.disconnect();
      await pgP8.close();
    }
  }, 150_000);

  /**
   * A login role on `pg`'s database that row-level security filters: every table with row security gets a policy
   * showing all rows, except the `hidden` ones, which show the role none. `prepare` runs as the owner before connecting.
   */
  async function filteredRole(pg: BrainEngine, hidden: string[], prepare?: (role: string) => Promise<void>): Promise<{ engine: PostgresEngine; url: string; drop: () => Promise<void> }> {
    const role = `gbrain_test_rls_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await pg.executeRaw(`CREATE ROLE ${role} LOGIN PASSWORD 'test' NOSUPERUSER NOBYPASSRLS`);
    const drop = async () => {
      await pg.executeRaw(`REASSIGN OWNED BY ${role} TO CURRENT_USER`);
      await pg.executeRaw(`DROP OWNED BY ${role}`);
      await pg.executeRaw(`DROP ROLE ${role}`);
    };
    try {
      await pg.executeRaw(`GRANT USAGE, CREATE ON SCHEMA public TO ${role}`);
      await pg.executeRaw(`GRANT ALL ON ALL TABLES IN SCHEMA public TO ${role}`);
      await pg.executeRaw(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
      const secured = await pg.executeRaw<{ t: string }>(
        `SELECT relname::text AS t FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relrowsecurity`);
      for (const { t } of secured) {
        if (!hidden.includes(t)) await pg.executeRaw(`CREATE POLICY test_show_all ON "${t}" USING (true) WITH CHECK (true)`);
      }
      for (const t of hidden) await pg.executeRaw(`ALTER TABLE "${t}" ENABLE ROW LEVEL SECURITY`);
      await prepare?.(role);
      const [{ db }] = await pg.executeRaw<{ db: string }>('SELECT current_database() AS db');
      const url = new URL(DB_URL); url.pathname = `/${db}`; url.username = role; url.password = 'test';
      const engine = new PostgresEngine();
      await engine.connect({ database_url: url.toString(), poolSize: 4 });
      return { engine, url: url.toString(), drop: async () => { await engine.disconnect(); await drop(); } };
    } catch (error) { await drop(); throw error; }
  }

  async function quietMigrate(source: BrainEngine, args: string[]): Promise<unknown> {
    const { log, warn, error } = console;
    console.log = console.warn = console.error = () => {};
    try { return await runMigrateEngine(source, args).then(() => null, (e: unknown) => e); }
    finally { Object.assign(console, { log, warn, error }); }
  }

  const insertFile = (engine: BrainEngine, sourceId: string, slug: string | null, path: string) => engine.executeRaw(
    `INSERT INTO files (source_id, page_slug, filename, storage_path, content_hash, metadata) VALUES ($1, $2, 'f.pdf', $3, $3, '{}'::jsonb)`, [sourceId, slug, path]);
  const insertPage = (engine: BrainEngine, sourceId: string, slug: string, frontmatter: Record<string, unknown> = {}) =>
    engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'body', frontmatter }, { sourceId });

  const filteredSources: Array<{ name: string; hidden: string[]; names: string; seed: (e: BrainEngine) => Promise<void>; prepare?: (e: BrainEngine, role: string) => Promise<void> }> = [
    {
      name: 'enabled members are hidden', hidden: ['access_members'], names: 'access_members',
      seed: async e => {
        await insertPage(e, 'default', 'notes/plain');
        await insertFile(e, 'default', 'notes/plain', 'default/plain.pdf');
        await insertFile(e, 'default', null, 'unsorted/plain.pdf');
        await e.executeRaw(`INSERT INTO access_members (id, display_name, labelled_only) VALUES ('bot-guest', 'Guest Bot', true)`);
      },
    },
    {
      name: 'the role sees one source only', hidden: ['pages', 'sources'], names: 'pages',
      seed: async e => {
        await e.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('alpha', 'A', '{}'::jsonb), ('beta', 'B', '{}'::jsonb)`);
        await insertPage(e, 'beta', 'notes/shared', { visibility: 'private' });
        await insertPage(e, 'alpha', 'notes/own');
        await insertFile(e, 'alpha', 'notes/shared', 'alpha/shared.pdf');
        await insertFile(e, 'alpha', 'notes/own', 'alpha/own.pdf');
      },
      prepare: async (e, role) => {
        await e.executeRaw(`CREATE POLICY test_one_source ON pages USING (source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')))`);
        await e.executeRaw(`CREATE POLICY test_one_source ON sources USING (id = ANY(string_to_array(current_setting('app.scopes', true), ',')))`);
        await e.executeRaw(`ALTER ROLE ${role} SET app.scopes = 'alpha'`);
      },
    },
    {
      name: 'a several-people setting is hidden', hidden: ['config'], names: 'config',
      seed: async e => {
        await insertPage(e, 'default', 'notes/plain');
        await insertFile(e, 'default', null, 'unsorted/plain.pdf');
        await e.setConfig('access.serves', 'several');
      },
    },
  ];

  for (const c of filteredSources) {
    test(`a source role that row-level security filters is refused before the target is opened: ${c.name}`, async () => {
      const pg = await pgTemplate.clone();
      const { home, cleanup } = setupHome({ engine: 'postgres', database_url: 'postgresql://unused/source' });
      const targetPath = join(home, 'target.pglite');
      let role: Awaited<ReturnType<typeof filteredRole>> | null = null;
      try {
        await c.seed(pg.engine);
        role = await filteredRole(pg.engine, c.hidden, name => c.prepare?.(pg.engine, name) ?? Promise.resolve());
        const error = await quietMigrate(role.engine, ['--to', 'pglite', '--path', targetPath]);
        expect(error).toMatchObject({ code: 'writer_coordinator_required', reason: 'row_security' });
        expect((error as Error).message).toContain(c.names);
        expect((error as { suggestion?: string }).suggestion).toContain('BYPASSRLS');
        expect(loadConfigFileOnly()?.engine).toBe('postgres');
        expect(existsSync(targetPath)).toBe(false);
      } finally {
        await role?.drop();
        await pg.close();
        cleanup();
      }
    }, 150_000);
  }

  test('a Postgres target role that row-level security filters is refused with the target unchanged', async () => {
    const pg = await pgTemplate.clone();
    const { home, cleanup } = setupHome({ engine: 'pglite', database_path: join(tmpdir(), 'placeholder.pglite') });
    const source = new PGLiteEngine();
    let role: Awaited<ReturnType<typeof filteredRole>> | null = null;
    try {
      await source.connect({ database_path: join(home, 'source.pglite') });
      await source.initSchema();
      await insertPage(source, 'default', 'notes/plain');
      await insertFile(source, 'default', null, 'unsorted/plain.pdf');
      await pg.engine.executeRaw(`INSERT INTO access_members (id, display_name) VALUES ('stale-member', 'Stale')`);
      role = await filteredRole(pg.engine, ['access_members']);
      const error = await quietMigrate(source, ['--to', 'postgres', '--url', role.url]);
      expect(error).toMatchObject({ code: 'writer_coordinator_required', reason: 'row_security' });
      expect((error as Error).message).toContain('target');
      expect(loadConfigFileOnly()?.engine).toBe('pglite');
      expect(await pg.engine.executeRaw('SELECT slug FROM pages')).toEqual([]);
      expect(await pg.engine.executeRaw('SELECT storage_path FROM files')).toEqual([]);
    } finally {
      await role?.drop();
      await source.disconnect();
      await pg.close();
      cleanup();
    }
  }, 150_000);

  test('a non-superuser owner of every table without BYPASSRLS still migrates; FORCE ROW LEVEL SECURITY on one table refuses it', async () => {
    const pg = await pgTemplate.clone();
    const { home, cleanup } = setupHome({ engine: 'postgres', database_url: 'postgresql://unused/source' });
    let role: Awaited<ReturnType<typeof filteredRole>> | null = null;
    let target: PGLiteEngine | null = null;
    try {
      await insertPage(pg.engine, 'default', 'notes/plain');
      await insertFile(pg.engine, 'default', 'notes/plain', 'default/plain.pdf');
      role = await filteredRole(pg.engine, [], async name => {
        const tables = await pg.engine.executeRaw<{ t: string }>(`SELECT relname::text AS t FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p')`);
        for (const { t } of tables) await pg.engine.executeRaw(`ALTER TABLE "${t}" OWNER TO ${name}`);
      });
      await pg.engine.executeRaw('ALTER TABLE access_members ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY');
      expect(await quietMigrate(role.engine, ['--to', 'pglite', '--path', join(home, 'forced.pglite')])).toMatchObject({ reason: 'row_security' });
      await pg.engine.executeRaw('ALTER TABLE access_members NO FORCE ROW LEVEL SECURITY');

      const targetPath = join(home, 'target.pglite');
      expect(await quietMigrate(role.engine, ['--to', 'pglite', '--path', targetPath])).toBeNull();
      expect(currentExitCode()).toBe(0);
      expect(loadConfigFileOnly()?.engine).toBe('pglite');
      target = new PGLiteEngine();
      await target.connect({ database_path: targetPath });
      expect(await target.executeRaw<{ storage_path: string }>('SELECT storage_path FROM files')).toEqual([{ storage_path: 'default/plain.pdf' }]);
    } finally {
      await target?.disconnect();
      await role?.drop();
      await pg.close();
      cleanup();
    }
  }, 150_000);
});
