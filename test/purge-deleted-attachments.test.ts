/**
 * The retention purge (`gbrain pages purge-deleted`, the cycle's purge phase, `gbrain maintain --purge`) hard-deletes
 * pages soft-deleted past the recovery window, and never deleted their attachments' stored objects. On a managed brain
 * each page purge removed the page's files rows and returned their storage paths, which the retention purge dropped:
 * only `delete_page --purge` deleted the objects (finishPagePurge). On a classic brain the page rows were deleted
 * outright and the files rows stayed too, with no page. Either way the bytes stayed in storage after the page was gone.
 *
 * Real PGLite (classic in process, managed through test/helpers/managed-brain.ts), the local storage backend.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { withEnv } from './helpers/with-env.ts';

const PAGE = '---\ntitle: Plan\ntype: note\n---\n# Plan\n\nBody.\n';
let classic: PGLiteEngine;
let classicHome: string;

/** config.json under `dir` (GBRAIN_HOME), so the purge (which reads the CLI config) and the ops use one local store. */
function storeUnder(dir: string): { backend: 'local'; bucket: string; localPath: string } {
  const storage = { backend: 'local' as const, bucket: 'brain-files', localPath: join(dir, 'store') };
  mkdirSync(join(dir, '.gbrain'), { recursive: true });
  writeFileSync(join(dir, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', embedding_disabled: true, storage }));
  return storage;
}

/** Attach a file to `slug`, soft-delete the page, then run the retention purge with a recovery window of `hours`. */
async function attachDeleteAndPurge(brain: BrainEngine, ctx: OperationContext, dir: string, slug: string, hours: number) {
  const upload = join(dir, 'attachment.txt');
  writeFileSync(upload, 'attachment bytes');
  expect(await operationsByName.file_upload!.handler(ctx, { path: upload, page_slug: slug })).toMatchObject({ status: 'uploaded' });
  const stored = join(String((ctx.config as { storage: { localPath: string } }).storage.localPath), slug, 'attachment.txt');
  expect(existsSync(stored)).toBe(true);
  const snapshot = await brain.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true });
  await operationsByName.delete_page!.handler(ctx, { slug, request_id: randomUUID(), expected_revision: snapshot!.revision, wait_ms: 30_000 });
  const purged = await purgeDeletedPagesCoordinated(brain, hours, { allowBulkPurge: true });
  return { purged, stored };
}

const classicEnv = () => ({ GBRAIN_HOME: classicHome, GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined });
const classicCtx = (storage: ReturnType<typeof storeUnder>): OperationContext => ({ engine: classic, config: { engine: 'pglite', embedding_disabled: true, storage } as never,
  logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false, sourceId: 'default' });

beforeAll(async () => {
  classic = new PGLiteEngine();
  await classic.connect({});
  await classic.initSchema();
  classicHome = mkdtempSync(join(tmpdir(), 'gbrain-purge-attachments-'));
}, 60_000);

afterAll(async () => {
  await disposePersistenceConsumer(classic);
  await classic.disconnect();
  rmSync(classicHome, { recursive: true, force: true });
}, 60_000);

describe('the retention purge removes the attachments of the pages it purges', () => {
  test('managed brain: the stored object goes with the page and its files row', () => managedBrain(async ({ engine: brain, ctx, root }) => {
    const storage = storeUnder(dirname(root));
    const withStore: OperationContext = { ...ctx, config: { ...ctx.config, storage } as never };
    expect(await operationsByName.put_page!.handler(withStore, { slug: 'notes/plan', content: PAGE, request_id: randomUUID(), wait_ms: 30_000 }))
      .toMatchObject({ state: 'committed' });
    const { purged, stored } = await attachDeleteAndPurge(brain, withStore, dirname(root), 'notes/plan', 0);
    expect(purged.slugs).toEqual(['notes/plan']);
    expect(await brain.executeRaw('SELECT storage_path FROM files')).toEqual([]);
    expect(existsSync(stored)).toBe(false);
  }), 120_000);

  test('classic brain: the files row and the stored object go with the page', () => withEnv(classicEnv(), async () => {
    const storage = storeUnder(classicHome);
    await importFromContent(classic, 'notes/plan', PAGE, { noEmbed: true, sourceId: 'default' });
    const { purged, stored } = await attachDeleteAndPurge(classic, classicCtx(storage), classicHome, 'notes/plan', 0);
    expect(purged.slugs).toEqual(['notes/plan']);
    expect(await classic.executeRaw("SELECT storage_path FROM files WHERE storage_path LIKE 'notes/plan/%'")).toEqual([]);
    expect(existsSync(stored)).toBe(false);
  }), 60_000);

  // An image import or a git-lane upload records a path in the brain repo, with no backend lane. The bucket may hold
  // that file's copy under the same key (`gbrain files mirror <brain-dir>`; the only copy after `files redirect`,
  // whose pointer makes sync delete the image page): the purge of the page never deletes it.
  for (const lane of [{}, { storage: 'git' }]) {
    test(`a repo-path row (metadata ${JSON.stringify(lane)}) never takes the bucket object under the same key`, () => managedBrain(async ({ engine: brain, ctx, root }) => {
      const storage = storeUnder(dirname(root));
      const withStore: OperationContext = { ...ctx, config: { ...ctx.config, storage } as never };
      expect(await operationsByName.put_page!.handler(withStore, { slug: 'notes/plan', content: PAGE, request_id: randomUUID(), wait_ms: 30_000 }))
        .toMatchObject({ state: 'committed' });
      const [page] = await brain.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'default' AND slug = 'notes/plan'");
      await brain.executeRaw(`INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
        VALUES ('default', 'notes/plan', $1, 'logo.png', 'notes/plan/logo.png', 'image/png', 4, 'h', $2::jsonb)`, [page!.id, JSON.stringify(lane)]);
      mkdirSync(join(storage.localPath, 'notes', 'plan'), { recursive: true });
      writeFileSync(join(storage.localPath, 'notes', 'plan', 'logo.png'), 'mirrored copy');
      const { purged, stored } = await attachDeleteAndPurge(brain, withStore, dirname(root), 'notes/plan', 0);
      expect(purged.slugs).toEqual(['notes/plan']);
      expect(existsSync(stored)).toBe(false);
      expect(existsSync(join(storage.localPath, 'notes', 'plan', 'logo.png'))).toBe(true);
    }), 120_000);
  }

  test('control: a soft-deleted page inside its recovery window keeps its attachment', () => managedBrain(async ({ engine: brain, ctx, root }) => {
    const storage = storeUnder(dirname(root));
    const withStore: OperationContext = { ...ctx, config: { ...ctx.config, storage } as never };
    expect(await operationsByName.put_page!.handler(withStore, { slug: 'notes/kept', content: PAGE, request_id: randomUUID(), wait_ms: 30_000 }))
      .toMatchObject({ state: 'committed' });
    const { purged, stored } = await attachDeleteAndPurge(brain, withStore, dirname(root), 'notes/kept', 72);
    expect(purged.slugs).toEqual([]);
    expect((await brain.executeRaw<{ storage_path: string }>('SELECT storage_path FROM files')).map(r => r.storage_path)).toEqual(['notes/kept/attachment.txt']);
    expect(existsSync(stored)).toBe(true);
  }), 120_000);

  test('classic brain: a repo-path row never takes the bucket object under the same key', () => withEnv(classicEnv(), async () => {
    const storage = storeUnder(classicHome);
    await importFromContent(classic, 'notes/image-page', PAGE, { noEmbed: true, sourceId: 'default' });
    const [page] = await classic.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'default' AND slug = 'notes/image-page'");
    await classic.executeRaw(`INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
      VALUES ('default', 'notes/image-page', $1, 'logo.png', 'notes/image-page/logo.png', 'image/png', 4, 'h', '{}'::jsonb)`, [page!.id]);
    mkdirSync(join(storage.localPath, 'notes', 'image-page'), { recursive: true });
    writeFileSync(join(storage.localPath, 'notes', 'image-page', 'logo.png'), 'mirrored copy');
    const { purged, stored } = await attachDeleteAndPurge(classic, classicCtx(storage), classicHome, 'notes/image-page', 0);
    expect(purged.slugs).toEqual(['notes/image-page']);
    expect(existsSync(stored)).toBe(false);
    expect(existsSync(join(storage.localPath, 'notes', 'image-page', 'logo.png'))).toBe(true);
  }), 60_000);

  test('control (classic): the attachment of a page that is not purged stays', () => withEnv(classicEnv(), async () => {
    const storage = storeUnder(classicHome);
    await importFromContent(classic, 'notes/other', PAGE, { noEmbed: true, sourceId: 'default' });
    const upload = join(classicHome, 'other.txt');
    writeFileSync(upload, 'other bytes');
    await operationsByName.file_upload!.handler(classicCtx(storage), { path: upload, page_slug: 'notes/other' });
    await importFromContent(classic, 'notes/gone', PAGE, { noEmbed: true, sourceId: 'default' });
    const { purged } = await attachDeleteAndPurge(classic, classicCtx(storage), classicHome, 'notes/gone', 0);
    expect(purged.slugs).toEqual(['notes/gone']);
    expect((await classic.executeRaw<{ storage_path: string }>("SELECT storage_path FROM files WHERE page_slug = 'notes/other'")).map(r => r.storage_path))
      .toEqual(['notes/other/other.txt']);
    expect(existsSync(join(storage.localPath, 'notes/other/other.txt'))).toBe(true);
  }), 60_000);
});
