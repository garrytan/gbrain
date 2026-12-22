/**
 * `gbrain files sync` over files it uploaded itself (#13280, regression from #13163).
 *
 * Protects: a file no page owns keeps syncing whatever source the run resolves to. Releases before #13163 recorded
 * every synced file under `default` (on Windows also without its folder), so the run's source alone never proves that
 * somebody else owns the file. Also protects the other half: relaxing that never lets a run overwrite the attachment
 * of a page that was renamed, soft-deleted, sits in an archived source, or belongs to another source, nor the file a
 * different folder uploaded under another source.
 * Fails when: a rerun over the command's own files prints CONFLICT and exits 1, or when a protected file's stored
 * bytes or row change.
 * Seams: the real command on PGLite and Postgres with the `local` storage backend in a temp folder. The working
 * directory is set through the recorded session directory, which is what source resolution reads.
 *
 * Synthetic fixtures only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { runFiles } from '../src/commands/files.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importImageFile } from '../src/core/import-file.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { captureHookSessionCwd, HOOK_CWD_ENV } from '../src/core/session-cwd.ts';
import { executeRawJsonb } from '../src/core/sql-query.ts';
import { slugifyPath } from '../src/core/sync.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const SOURCES = ['notes', 'work', 'shelved'];

for (const backend of testBackends()) {
  describe(`#13280 files sync over its own files (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let root: string;
    let homeDir: string;
    let store: string;
    let media: string;
    let folders: Record<string, string>;

    beforeAll(async () => {
      if (backend === 'postgres') {
        const db = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = db.engine;
        close = db.close;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
      await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
      root = mkdtempSync(join(tmpdir(), `gbrain-13280-${backend}-`));
      homeDir = join(root, 'home');
      store = join(root, 'store');
      mkdirSync(join(homeDir, '.gbrain'), { recursive: true });
      writeFileSync(join(homeDir, '.gbrain', 'config.json'), JSON.stringify({
        engine: backend,
        storage: { backend: 'local', bucket: 'test-bucket', localPath: store },
      }));
    }, 180_000);

    afterAll(async () => {
      if (engine) await disposePersistenceConsumer(engine);
      await close?.();
      if (root) rmSync(root, { recursive: true, force: true });
    });

    beforeEach(async () => {
      for (const table of ['files', 'pages', 'slug_aliases', 'slug_rename_history']) await engine.executeRaw(`DELETE FROM ${table}`);
      await engine.executeRaw(`DELETE FROM sources WHERE id <> 'default'`);
      folders = {};
      for (const id of SOURCES) {
        folders[id] = mkdtempSync(join(root, `${id}-`));
        await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', [id, folders[id]]);
      }
      await engine.setConfig('sources.default', '');
      rmSync(store, { recursive: true, force: true });
      mkdirSync(store);
      media = mkdtempSync(join(root, 'media-'));
    });

    afterEach(() => {
      _resetCliExitVerdictForTests();
      process.exitCode = 0;
    });

    const put = (base: string, path: string, bytes: string) => {
      mkdirSync(dirname(join(base, path)), { recursive: true });
      writeFileSync(join(base, path), bytes);
    };
    const stored = (path: string) => readFileSync(join(store, path), 'utf8');
    const row = async (path: string) => (await engine.executeRaw<Record<string, unknown>>(
      'SELECT source_id, page_id, page_slug, content_hash FROM files WHERE storage_path = $1', [path]))[0];
    const makePage = (slug: string, sourceId: string) =>
      engine.putPage(slug, { type: 'person', title: slug, compiled_truth: 'Synthetic body.', timeline: '' }, { sourceId });

    /** The object and row a release before #13163 left behind; `folder: null` is what a Windows run recorded. */
    const uploadedByOldRelease = async (path: string, bytes: string, folder: string | null = path.includes('/') ? dirname(path) : null) => {
      put(store, path, bytes);
      await engine.executeRaw(
        `INSERT INTO files (page_slug, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
         VALUES ($1, $2, $3, 'application/octet-stream', $4, $5, '{"storage":"local"}'::jsonb)`,
        [folder, basename(path), path, Buffer.byteLength(bytes), sha256(bytes)]);
    };

    const sync = async (opts: { dir?: string; cwd?: string; flags?: string[]; envSource?: string; home?: string } = {}) => {
      const lines: string[] = [];
      const { log, error } = console;
      _resetCliExitVerdictForTests();
      process.exitCode = 0;
      await withEnv({ GBRAIN_HOME: opts.home ?? homeDir, GBRAIN_SOURCE: opts.envSource, CI: '1', [HOOK_CWD_ENV]: opts.cwd ?? root }, async () => {
        captureHookSessionCwd();
        console.log = console.error = (...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); };
        try {
          await runFiles(engine, ['sync', opts.dir ?? media, ...(opts.flags ?? [])]);
        } finally {
          console.log = log;
          console.error = error;
          captureHookSessionCwd();
        }
      });
      const done = lines.find(line => line.startsWith('Files sync complete:')) ?? '';
      const count = (label: RegExp) => Number(done.match(label)?.[1] ?? 0);
      return {
        exit: currentExitCode(),
        uploaded: count(/(\d+) uploaded/),
        skipped: count(/(\d+) skipped/),
        conflicts: lines.filter(line => line.includes('CONFLICT')).map(line => line.match(/CONFLICT ([^:]+):/)![1]!),
      };
    };
    const clean = (uploaded: number, skipped: number) => ({ exit: 0, uploaded, skipped, conflicts: [] as string[] });
    const refused = (...conflicts: string[]) => ({ exit: 1, uploaded: 0, skipped: 0, conflicts });

    const RUNS: Array<{ name: string; prepare?: () => Promise<void>; opts?: () => Parameters<typeof sync>[0] }> = [
      { name: 'the only source that was added', prepare: async () => { await engine.executeRaw(`DELETE FROM sources WHERE id IN ('work', 'shelved')`); } },
      { name: 'sources.default', prepare: () => engine.setConfig('sources.default', 'notes') },
      { name: 'the folder you are in', opts: () => ({ cwd: folders.notes! }) },
      { name: '--source', opts: () => ({ flags: ['--source', 'notes'] }) },
      { name: 'GBRAIN_SOURCE', opts: () => ({ envSource: 'notes' }) },
    ];
    for (const run of RUNS) {
      test(`row 1: files an earlier release uploaded keep syncing when the source comes from ${run.name}`, async () => {
        await run.prepare?.();
        await uploadedByOldRelease('media/2026/logo.png', 'logo v1');
        await uploadedByOldRelease('cover.png', 'cover');
        put(media, 'media/2026/logo.png', 'logo v2');
        put(media, 'cover.png', 'cover');

        expect(await sync(run.opts?.())).toEqual(clean(1, 1));
        expect(stored('media/2026/logo.png')).toBe('logo v2');
        expect(await row('media/2026/logo.png')).toEqual({ source_id: 'default', page_id: null, page_slug: 'media/2026', content_hash: sha256('logo v2') });
        expect(await sync(run.opts?.())).toEqual(clean(0, 2));

        const otherCheckout = mkdtempSync(join(root, 'media-'));
        put(otherCheckout, 'media/2026/logo.png', 'logo v3');
        expect(await sync({ ...run.opts?.(), dir: otherCheckout })).toEqual(clean(1, 0));
        expect(stored('media/2026/logo.png')).toBe('logo v3');
      }, 60_000);
    }

    test('row 2: files recorded on Windows without their folder keep syncing, also in a page folder', async () => {
      await makePage('people/alice-example', 'default');
      await uploadedByOldRelease('media/2026/logo.png', 'logo v1', null);
      await uploadedByOldRelease('people/alice-example/cv.pdf', 'cv v1', null);
      put(media, 'media/2026/logo.png', 'logo v2');
      put(media, 'people/alice-example/cv.pdf', 'cv v2');

      expect(await sync()).toEqual(clean(2, 0));
      expect(stored('media/2026/logo.png')).toBe('logo v2');
      expect(stored('people/alice-example/cv.pdf')).toBe('cv v2');
      expect(await sync()).toEqual(clean(0, 2));

      put(media, 'media/2026/logo.png', 'logo v3');
      expect((await sync({ flags: ['--source', 'notes'] })).conflicts).not.toContain('media/2026/logo.png');
      expect(stored('media/2026/logo.png')).toBe('logo v3');
    }, 60_000);

    for (const [first, second] of [['inside', 'outside'], ['outside', 'inside']] as const) {
      for (const fallback of ['', 'work']) {
        test(`row 3: the same folder synced from ${first} a source's folder, then from ${second} (sources.default '${fallback}')`, async () => {
          await engine.setConfig('sources.default', fallback);
          const cwd = { inside: folders.notes!, outside: root };
          put(media, 'media/2026/logo.png', 'logo v1');
          expect(await sync({ cwd: cwd[first] })).toEqual(clean(1, 0));
          const before = await row('media/2026/logo.png');

          put(media, 'media/2026/logo.png', 'logo v2');
          expect(await sync({ cwd: cwd[second] })).toEqual(clean(1, 0));
          expect(stored('media/2026/logo.png')).toBe('logo v2');
          expect(await row('media/2026/logo.png')).toEqual({ ...before!, content_hash: sha256('logo v2') });
          expect(await sync({ cwd: cwd[first] })).toEqual(clean(0, 1));
        }, 60_000);
      }
    }

    const importPicture = async (path: string, sourceId: string, appended = Buffer.alloc(0)) => {
      mkdirSync(dirname(join(media, path)), { recursive: true });
      writeFileSync(join(media, path), Buffer.concat([readFileSync('test/fixtures/images/tiny.avif'), appended]));
      const result = await withEnv({ GBRAIN_HOME: homeDir }, () => importImageFile(engine, join(media, path), path, { noEmbed: true, sourceId }));
      expect(result.status).toBe('imported');
    };

    test('row 4: a picture that is also an image page is skipped, and its edit is uploaded', async () => {
      await importPicture('Photos/Harbor.png', 'notes');
      await engine.setConfig('sources.default', 'notes');
      const before = await row('Photos/Harbor.png');

      expect(await sync()).toEqual(clean(0, 1));
      expect(existsSync(join(store, 'Photos/Harbor.png'))).toBe(false);
      expect(await row('Photos/Harbor.png')).toEqual(before!);

      put(media, 'Photos/Harbor.png', 'harbor, retouched');
      expect(await sync()).toEqual(clean(1, 0));
      expect(stored('Photos/Harbor.png')).toBe('harbor, retouched');
      expect(await row('Photos/Harbor.png')).toEqual({ ...before!, content_hash: sha256('harbor, retouched') });

      await engine.setConfig('sources.default', '');
      expect(await sync({ cwd: folders.work! })).toEqual(clean(0, 1));
      put(media, 'Photos/Harbor.png', 'harbor, cropped');
      expect(await sync()).toEqual(refused('Photos/Harbor.png'));
      expect(stored('Photos/Harbor.png')).toBe('harbor, retouched');

      rmSync(join(store, 'Photos/Harbor.png'));
      put(media, 'Photos/Harbor.png', 'harbor, retouched');
      expect(await sync({ cwd: folders.notes! })).toEqual(clean(1, 0));
      expect(stored('Photos/Harbor.png')).toBe('harbor, retouched');
    }, 60_000);

    for (const uploadedSince of [true, false]) {
      test(`row 4: a picture an earlier release uploaded under default ${uploadedSince ? 'keeps syncing' : 'is skipped, and its edit refused,'} when that release ${uploadedSince ? 'uploaded it again' : 'never uploaded it'} after it became an image page`, async () => {
        const path = 'photos/harbor.png';
        const picture = readFileSync('test/fixtures/images/tiny.avif');
        await uploadedByOldRelease(path, '');
        writeFileSync(join(store, path), picture);
        await importPicture(path, 'notes');
        if (uploadedSince) await engine.executeRaw(`UPDATE files SET metadata = '{"storage":"local"}'::jsonb WHERE storage_path = $1`, [path]);
        expect(await row(path)).toMatchObject({ source_id: 'default', page_slug: path });
        expect(await sync({ cwd: folders.notes! })).toEqual(clean(0, 1));
        for (const edit of ['harbor, retouched', 'harbor, retouched twice']) {
          put(media, path, edit);
          expect(await sync({ cwd: folders.notes! })).toEqual(uploadedSince ? clean(1, 0) : refused(path));
          expect(readFileSync(join(store, path)).equals(uploadedSince ? Buffer.from(edit) : picture)).toBe(true);
        }
      }, 60_000);
    }

    for (const first of ['image page of notes', 'upload of notes', 'image page of default', 'upload of default']) test(`a source never overwrites a stored picture it imported at the same path after the ${first}`, async () => {
      const path = 'photos/harbor.png';
      const picture = readFileSync('test/fixtures/images/tiny.avif');
      const owner = first.endsWith('notes') ? 'notes' : 'default';
      put(media, path, '');
      writeFileSync(join(media, path), picture);
      if (first.startsWith('upload')) expect(await sync({ cwd: owner === 'notes' ? folders.notes! : root })).toEqual(clean(1, 0));
      else {
        await importPicture(path, owner);
        put(store, path, '');
        writeFileSync(join(store, path), picture);
      }
      await importPicture(path, 'work');
      const before = await row(path);
      expect(before).toMatchObject({ source_id: owner, page_slug: path });
      put(media, path, 'harbor of work');
      expect(await sync({ cwd: folders.work! })).toEqual(refused(path));
      expect(readFileSync(join(store, path)).equals(picture)).toBe(true);
      expect(await row(path)).toEqual(before!);
    }, 60_000);

    for (const folder of ['photos', 'Photos']) test(`a run of default never overwrites the picture of another source, also when default has a page for ${folder}`, async () => {
      const path = `${folder}/harbor.png`;
      await importPicture(path, 'notes');
      put(media, path, 'harbor of notes');
      expect(await sync({ cwd: folders.notes! })).toEqual(clean(1, 0));
      const before = await row(path);
      await makePage('photos', 'default');
      put(media, path, 'harbor of default');
      expect(await sync()).toEqual(refused(path));
      expect(await sync({ flags: ['--source', 'default'] })).toEqual(refused(path));
      expect(stored(path)).toBe('harbor of notes');
      expect(await row(path)).toEqual(before!);
    }, 60_000);

    test('a source never records its picture on the image page another source has for the same path', async () => {
      const path = 'photos/harbor.png';
      await importPicture(path, 'notes');
      await importPicture(path, 'work', Buffer.from([0]));
      const before = await row(path);
      put(media, path, 'harbor of notes');
      expect(await sync({ cwd: folders.notes! })).toEqual(refused(path));
      expect(existsSync(join(store, path))).toBe(false);
      expect(await row(path)).toEqual(before!);
    }, 60_000);

    test('a picture whose stored object cannot be read is refused', async () => {
      const path = 'photos/harbor.png';
      await importPicture(path, 'notes');
      mkdirSync(join(store, path), { recursive: true });
      put(media, path, 'harbor, retouched');
      expect(await sync({ cwd: folders.notes! })).toEqual(refused(path));
    }, 60_000);

    test('a file kept in the brain repo is not continued under another source', async () => {
      const path = 'media/2026/logo.png';
      await uploadedByOldRelease(path, 'logo v1');
      await engine.executeRaw(`UPDATE files SET metadata = '{"storage":"git"}'::jsonb WHERE storage_path = $1`, [path]);
      put(media, path, 'logo v2');
      expect(await sync({ cwd: folders.notes! })).toEqual(refused(path));
      expect(stored(path)).toBe('logo v1');
    }, 60_000);

    test('a picture edited and imported again before the sync is refused, not reported as unchanged', async () => {
      const path = 'photos/harbor.png';
      put(media, path, '');
      copyFileSync('test/fixtures/images/tiny.avif', join(media, path));
      expect(await sync({ cwd: folders.notes! })).toEqual(clean(1, 0));
      await importPicture(path, 'notes');
      expect(await sync({ cwd: folders.notes! })).toEqual(clean(0, 1));

      await importPicture(path, 'notes', Buffer.from([0]));
      const edited = readFileSync(join(media, path));
      expect((await row(path))!.content_hash).toBe(sha256(edited));
      expect(readFileSync(join(store, path)).equals(edited)).toBe(false);

      expect(await sync({ cwd: folders.notes! })).toEqual(refused(path));
      expect(readFileSync(join(store, path)).equals(readFileSync('test/fixtures/images/tiny.avif'))).toBe(true);
    }, 60_000);

    test('a picture never overwrites unrecorded stored bytes of the same size as an earlier version', async () => {
      const path = 'photos/harbor.png';
      await importPicture(path, 'notes');
      await importPicture(path, 'notes', Buffer.from([0]));
      const unrelated = 'x'.repeat(readFileSync('test/fixtures/images/tiny.avif').length);
      put(store, path, unrelated);
      expect(await sync({ cwd: folders.notes! })).toEqual(refused(path));
      expect(stored(path)).toBe(unrelated);
    }, 60_000);

    test('an uploaded picture that is missing from storage uploads again', async () => {
      const path = 'photos/harbor.png';
      await importPicture(path, 'notes');
      put(media, path, 'harbor, retouched');
      expect(await sync({ cwd: folders.notes! })).toEqual(clean(1, 0));
      rmSync(join(store, path));
      expect(await sync({ cwd: folders.notes! })).toEqual(clean(1, 0));
      expect(stored(path)).toBe('harbor, retouched');
    }, 60_000);

    test('a picture never overwrites stored bytes that nothing shows to be its earlier copy', async () => {
      const path = 'photos/harbor.png';
      await importPicture(path, 'notes');
      put(store, path, 'bytes nobody recorded');
      expect(await sync({ cwd: folders.notes! })).toEqual(refused(path));
      put(media, path, 'harbor, retouched');
      expect(await sync({ cwd: folders.notes! })).toEqual(refused(path));
      expect(stored(path)).toBe('bytes nobody recorded');
    }, 60_000);

    test('a picture stays refused when its image page was renamed, deleted, or belongs to another source than the run changes', async () => {
      for (const name of ['moved', 'deleted', 'other']) await importPicture(`photos/${name}.png`, 'notes');
      await engine.updateSlug('photos/moved.png', 'photos/kept.png', { sourceId: 'notes' });
      await engine.softDeletePage('photos/deleted.png', { sourceId: 'notes' });
      expect(await sync({ cwd: folders.notes! })).toEqual({ exit: 1, uploaded: 0, skipped: 1, conflicts: ['photos/deleted.png', 'photos/moved.png'] });

      expect(await sync({ flags: ['--source', 'work'] })).toEqual(refused('photos/deleted.png', 'photos/moved.png', 'photos/other.png'));
      put(media, 'photos/other.png', 'another picture');
      expect((await sync({ cwd: folders.work! })).conflicts).toEqual(['photos/deleted.png', 'photos/moved.png', 'photos/other.png']);
      expect(existsSync(join(store, 'photos'))).toBe(false);
    }, 60_000);

    for (const folder of ['people/alice-example', 'People/Alice-Example']) test(`an edited picture never overwrites the attachment of a page that left ${folder}`, async () => {
      const path = `${folder}/portrait.png`;
      await makePage('people/alice-example', 'notes');
      await importPicture(path, 'notes');
      put(store, path, 'the attachment of alice-example');
      await engine.executeRaw(`UPDATE files SET metadata = '{"storage":"local"}'::jsonb WHERE storage_path = $1`, [path]);
      await engine.updateSlug('people/alice-example', 'people/alice-renamed', { sourceId: 'notes' });
      put(media, path, 'another portrait');
      expect(await sync({ cwd: folders.notes! })).toEqual(refused(path));
      expect(await sync()).toEqual(refused(path));
      expect(stored(path)).toBe('the attachment of alice-example');
    }, 60_000);

    test('a file recorded under a source that was archived since stays refused, also from the same folder', async () => {
      put(media, 'media/2026/logo.png', 'logo of shelved');
      expect(await sync({ cwd: folders.shelved! })).toEqual(clean(1, 0));
      await engine.executeRaw(`UPDATE sources SET archived = true, archived_at = now() WHERE id = 'shelved'`);
      put(media, 'media/2026/logo.png', 'another logo');
      expect(await sync()).toEqual(refused('media/2026/logo.png'));
      expect(await sync({ cwd: folders.work! })).toEqual(refused('media/2026/logo.png'));
      expect(stored('media/2026/logo.png')).toBe('logo of shelved');
    }, 60_000);

    test('row 5: a file another source recorded stays refused when the run names its source', async () => {
      put(media, 'media/2026/logo.png', 'logo of notes');
      expect(await sync({ flags: ['--source', 'notes'] })).toEqual(clean(1, 0));
      const before = await row('media/2026/logo.png');
      expect(before).toMatchObject({ source_id: 'notes' });

      put(media, 'media/2026/logo.png', 'another logo');
      expect(await sync({ flags: ['--source', 'default'] })).toEqual(refused('media/2026/logo.png'));
      expect(await sync({ envSource: 'default' })).toEqual(refused('media/2026/logo.png'));
      expect(stored('media/2026/logo.png')).toBe('logo of notes');
      expect(await row('media/2026/logo.png')).toEqual(before!);
    }, 60_000);

    test('two folders that hold a file of the same name never overwrite each other across sources', async () => {
      const elsewhere = mkdtempSync(join(root, 'media-'));
      put(media, 'logo.png', 'logo of notes');
      put(elsewhere, 'logo.png', 'logo of something else');
      expect(await sync({ cwd: folders.notes! })).toEqual(clean(1, 0));
      expect(await sync({ dir: elsewhere, cwd: folders.work! })).toEqual(refused('logo.png'));
      expect(await sync({ dir: elsewhere })).toEqual(refused('logo.png'));
      expect(stored('logo.png')).toBe('logo of notes');

      put(media, 'banner.png', 'banner');
      expect(await sync()).toEqual(clean(1, 1));
      put(elsewhere, 'banner.png', 'other banner');
      expect((await sync({ dir: elsewhere, cwd: folders.work! })).conflicts).toEqual(['banner.png', 'logo.png']);
      expect(stored('banner.png')).toBe('banner');
    }, 60_000);

    for (const [name, idSaved] of [['another machine', true], ['a machine that cannot save its id', false]] as const) {
      test(`the same path on ${name} is another folder, so a file of another source stays refused`, async () => {
        const home = mkdtempSync(join(root, 'home-'));
        mkdirSync(join(home, '.gbrain'));
        copyFileSync(join(homeDir, '.gbrain', 'config.json'), join(home, '.gbrain', 'config.json'));
        if (!idSaved) writeFileSync(join(home, '.gbrain', 'persistence'), '');

        put(media, 'logo.png', 'logo of notes');
        expect(await sync({ cwd: folders.notes! })).toEqual(clean(1, 0));
        const before = await row('logo.png');
        put(media, 'logo.png', 'another logo');
        expect(await sync({ home, cwd: folders.work! })).toEqual(refused('logo.png'));
        expect(await sync({ home })).toEqual(refused('logo.png'));
        expect(stored('logo.png')).toBe('logo of notes');
        expect(await row('logo.png')).toEqual(before!);

        put(media, 'banner.png', 'banner');
        expect(await sync({ home })).toEqual({ exit: 1, uploaded: 1, skipped: 0, conflicts: ['logo.png'] });
        put(media, 'banner.png', 'other banner');
        expect((await sync({ cwd: folders.work! })).conflicts).toEqual(['banner.png']);
        expect(stored('banner.png')).toBe('banner');
      }, 60_000);
    }

    test('a gbrain id copied to another machine does not make its folder the same folder', async () => {
      put(media, 'logo.png', 'logo of notes');
      expect(await sync({ cwd: folders.notes! })).toEqual(clean(1, 0));
      const [recorded] = await engine.executeRaw<{ origin: string }>(`SELECT metadata->>'origin' AS origin FROM files WHERE storage_path = 'logo.png'`);
      const [host, , ...path] = recorded!.origin.split(':');
      await engine.executeRaw(`UPDATE files SET metadata = metadata || jsonb_build_object('origin', $1::text) WHERE storage_path = 'logo.png'`,
        [[host, 'f'.repeat(32), ...path].join(':')]);
      put(media, 'logo.png', 'another logo');
      expect(await sync({ cwd: folders.work! })).toEqual(refused('logo.png'));
      expect(stored('logo.png')).toBe('logo of notes');
    }, 60_000);

    test('a picture imported under default stays refused after its page was permanently deleted', async () => {
      const path = 'photos/harbor.png';
      await importPicture(path, 'default');
      put(store, path, 'harbor of default');
      await engine.deletePage(path, { sourceId: 'default' });
      expect(await row(path)).toMatchObject({ source_id: 'default', page_id: null });
      put(media, path, 'harbor of work');
      expect(await sync({ cwd: folders.work! })).toEqual(refused(path));
      expect(stored(path)).toBe('harbor of default');
    }, 60_000);

    const UPLOADS: Array<{ name: string; act: (file: string) => Promise<unknown> }> = [
      { name: 'files upload', act: file => runFiles(engine, ['upload', file, '--page', 'photos', '--source', 'default']) },
      { name: 'files upload-raw', act: file => runFiles(engine, ['upload-raw', file, '--page', 'photos', '--source', 'default', '--no-pointer']) },
      { name: 'file_upload', act: file => operationsByName.file_upload!.handler({
        engine, config: JSON.parse(readFileSync(join(homeDir, '.gbrain', 'config.json'), 'utf8')), logger: console, dryRun: false, remote: false, sourceId: 'default',
      } as OperationContext, { path: file, page_slug: 'photos' }) },
    ];
    for (const upload of UPLOADS) {
      test(`a file that ${upload.name} stored under default for a page that does not exist yet stays refused`, async () => {
        const path = 'photos/harbor.png';
        put(root, 'harbor.png', 'harbor of default');
        await withEnv({ GBRAIN_HOME: homeDir, GBRAIN_SOURCE: undefined, CI: '1' }, () => upload.act(join(root, 'harbor.png')));
        const before = await row(path);
        expect(before).toMatchObject({ source_id: 'default', page_id: null, page_slug: 'photos' });
        expect(await engine.executeRaw(`SELECT metadata->>'origin' AS origin FROM files WHERE storage_path = $1`, [path])).toEqual([{ origin: 'attachment' }]);
        put(media, path, 'harbor of work');
        expect(await sync({ cwd: folders.work! })).toEqual(refused(path));
        expect(await sync({ flags: ['--source', 'work'] })).toEqual(refused(path));
        expect(stored(path)).toBe('harbor of default');
        expect(await row(path)).toEqual(before!);
      }, 60_000);
    }

    for (const release of ['this', 'an earlier'] as const) {
      test(`a file that ${release} release uploaded without a page stays refused`, async () => {
        put(root, 'harbor.png', 'harbor of default');
        const path = `unsorted/${sha256('harbor of default').slice(0, 8)}-harbor.png`;
        if (release === 'this') await withEnv({ GBRAIN_HOME: homeDir, GBRAIN_SOURCE: undefined, CI: '1' }, () => runFiles(engine, ['upload', join(root, 'harbor.png'), '--source', 'default']));
        else await uploadedByOldRelease(path, 'harbor of default', null);
        put(media, path, 'another harbor');
        expect(await sync()).toEqual(refused(path));
        expect(await sync({ cwd: folders.work! })).toEqual(refused(path));
        expect(stored(path)).toBe('harbor of default');
      }, 60_000);
    }

    for (const [name, metadata] of [
      ['files upload-raw', { storage: 'local', upload_method: 'standard' }],
      ['a store with a prefix', { storage: 'local', prefix: 'brain-a' }],
    ] as const) {
      test(`a file that an earlier release stored through ${name} is not taken for a synced one`, async () => {
        const path = 'photos/harbor.png';
        await uploadedByOldRelease(path, 'harbor of default');
        await executeRawJsonb(engine, 'UPDATE files SET metadata = $2::jsonb WHERE storage_path = $1', [path], [metadata]);
        put(media, path, 'harbor of work');
        expect(await sync({ cwd: folders.work! })).toEqual(refused(path));
        expect(stored(path)).toBe('harbor of default');
      }, 60_000);
    }

    test('an attachment synced into a page stays refused after the page was permanently deleted', async () => {
      const path = 'people/alice-example/portrait.png';
      await makePage('people/alice-example', 'default');
      put(media, path, 'portrait of default');
      expect(await sync()).toEqual(clean(1, 0));
      await engine.deletePage('people/alice-example', { sourceId: 'default' });
      expect(await row(path)).toMatchObject({ source_id: 'default', page_id: null });
      put(media, path, 'portrait of work');
      expect(await sync({ cwd: folders.work! })).toEqual(refused(path));
      expect(stored(path)).toBe('portrait of default');
    }, 60_000);

    const GONE: Array<{ name: string; act: (slug: string) => Promise<unknown> }> = [
      { name: 'renamed', act: slug => engine.updateSlug(slug, `${slug}-new`, { sourceId: 'notes' }) },
      { name: 'renamed and its old name reused', act: async slug => {
        await engine.updateSlug(slug, `${slug}-new`, { sourceId: 'notes' });
        await makePage(slug, 'work');
      } },
      { name: 'soft-deleted', act: slug => engine.softDeletePage(slug, { sourceId: 'notes' }) },
      { name: 'in an archived source', act: () => engine.executeRaw(`UPDATE sources SET archived = true, archived_at = now() WHERE id = 'notes'`) },
      { name: 'in another source', act: async () => {} },
    ];
    for (const gone of GONE) {
      for (const [recordedOn, folder] of [
        ['Linux', 'people/alice-example'], ['Windows', 'people/alice-example'],
        ['Linux', 'People/Alice-Example'], ['Windows', 'People/Alice Example'], ['Linux', 'People/Alic\u0065\u0301-Example'],
      ] as const) {
        const slug = slugifyPath(folder);
        // The Linux row under a reused name goes to the page that has the name now, as before #13280.
        if (recordedOn === 'Linux' && folder === slug && gone.name.includes('reused')) continue;
        test(`a page's attachment that an earlier release recorded on ${recordedOn} in ${folder} stays refused when the page is ${gone.name}`, async () => {
          const path = `${folder}/cv.pdf`;
          await makePage(slug, 'notes');
          await uploadedByOldRelease(path, 'cv of alice-example', recordedOn === 'Windows' ? null : folder);
          await gone.act(slug);
          const before = await row(path);
          put(media, path, 'somebody else');

          expect(await sync({ cwd: folders.work! })).toEqual(refused(path));
          expect(await sync({ flags: ['--source', 'work'] })).toEqual(refused(path));
          expect(stored(path)).toBe('cv of alice-example');
          expect(await row(path)).toEqual(before!);
        }, 60_000);
      }
    }
  });
}
