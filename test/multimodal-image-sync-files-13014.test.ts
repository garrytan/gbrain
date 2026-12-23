/**
 * Regression suite for two multimodal image-sync data-loss bugs:
 *   1. #13014: importing/syncing an image at `<page_slug>/<filename>` must never
 *      steal another page's, another source's, or a backend attachment's `files`
 *      row, and purging the image page must never delete that attachment's blob.
 *   2. #13009 (Row 7): renaming a synced image under managed sync with
 *      `GBRAIN_EMBEDDING_MULTIMODAL=true` must preserve user-uploaded
 *      attachments and page-id/slug user rows across subsequent purge while
 *      replacing the image's own repo-asset row cleanly.
 *
 * Runs on both PGLite and real PostgreSQL 16 (via testBackends() +
 * test/postgres-unit-arms.txt), covering managed sync, classic import/sync,
 * embed --stale --images, and remote=true op callers.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importImageFile } from '../src/core/import-file.ts';
import { embedStaleImages } from '../src/core/embed-stale-images.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { discoverManagedSync } from '../src/core/persistence/sync-discovery.ts';
import { prepareManagedSyncImage } from '../src/core/persistence/sync-image.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { finishPagePurge } from '../src/core/persistence/page-purge.ts';
import { writeSlugRootMode } from '../src/core/sync-anchor.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { buildChecks } from '../src/commands/doctor.ts';
import { executeRawJsonb } from '../src/core/sql-query.ts';
import { upsertImageAssetFile } from '../src/core/engine-sql/image-files.ts';
import { gitHoldFix, readGitSourceHolds, writeGitHold } from '../src/core/persistence/sync-holds.ts';
import { gitHoldStatusJson, gitHoldStatusLines, readGitHoldStatuses } from '../src/core/persistence/connector-status.ts';
import { retryHeld } from '../src/commands/sources-retry-held.ts';
import { restampSource } from '../src/core/access/policy.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { pageMovedSinceAdmission } from '../src/core/persistence/sync-page-fault.ts';
import { opError } from '../src/core/ops/contract.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { __setEmbedTransportForTests, __setGenerateTextTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { rustStandIn } from './helpers/rust-stand-in.ts';
import { testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { withEnv } from './helpers/with-env.ts';

const PNG_BASE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const pngWithTag = (tag: string) => Buffer.concat([PNG_BASE, Buffer.from(tag, 'utf8')]);
const sha = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex');

const git = (root: string, ...args: string[]) =>
  execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const commit = (root: string, message: string) => {
  git(root, 'add', '-A');
  git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', message);
};

const writeRepoFile = (root: string, relPath: string, body: string | Buffer) => {
  mkdirSync(join(root, relPath, '..'), { recursive: true });
  writeFileSync(join(root, relPath), body);
};

const origFetch = globalThis.fetch;

for (const backend of testBackends()) {
  describe(`multimodal image-sync attachment protection (#13014) and rename preservation (#13009 row 7) [${backend}]`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void> = async () => {};
    let home = '';
    let storageDir = '';

    const env = () => ({
      GBRAIN_HOME: home,
      GBRAIN_EMBEDDING_MULTIMODAL: 'true',
      GBRAIN_EMBEDDING_IMAGE_OCR: 'false',
      GBRAIN_INTERACTIVE: '0',
      CI: '1',
    });

    const opCtx = (sourceId: string, remote = false): OperationContext => ({
      engine,
      config: {
        engine: backend,
        embedding_disabled: true,
        storage: { backend: 'local', bucket: 'test-bucket', localPath: storageDir },
      } as never,
      logger: { info() {}, warn() {}, error() {} },
      dryRun: false,
      remote,
      sourceId,
    });

    const callOp = (name: string, sourceId: string, params: Record<string, unknown>, remote = false) =>
      withEnv(env(), () => operationsByName[name]!.handler(opCtx(sourceId, remote), params)) as Promise<Record<string, any>>;

    const setupManagedSource = async (files: Record<string, string | Buffer>) => {
      const sourceId = `m${randomUUID().replace(/-/g, '').slice(0, 14)}`;
      const root = join(home, sourceId);
      mkdirSync(root, { recursive: true });
      git(root, 'init', '-q');
      for (const [rel, body] of Object.entries(files)) writeRepoFile(root, rel, body);
      commit(root, 'initial');
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [sourceId, root]);
      await claimWorktree(engine, sourceId, root);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      return { sourceId, root };
    };

    const setupClassicSource = async () => {
      const sourceId = `c${randomUUID().replace(/-/g, '').slice(0, 14)}`;
      const root = join(home, sourceId);
      mkdirSync(root, { recursive: true });
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [sourceId, root]);
      return { sourceId, root };
    };

    beforeAll(async () => {
      home = mkdtempSync(join(realpathSync.native(tmpdir()), `gbrain-13014-${backend}-`));
      if (backend === 'postgres') {
        const db = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = db.engine;
        close = db.close;
      } else {
        engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        close = () => engine.disconnect();
      }
    }, 180_000);

    beforeEach(() => {
      storageDir = mkdtempSync(join(home, 'storage-'));
      globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
        if (!String(url).includes('voyageai.com')) return origFetch(url as string, init as RequestInit);
        const n = (init?.body ? JSON.parse(init.body) as { inputs?: unknown[] } : {}).inputs?.length ?? 1;
        return new Response(
          JSON.stringify({
            data: Array.from({ length: n }, (_, index) => ({ embedding: Array.from({ length: 1024 }, () => 0.1), index })),
            model: 'voyage-multimodal-3',
            usage: { total_tokens: 10 * n },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as typeof fetch;
      __setEmbedTransportForTests((async (args: { values: unknown[] }) => ({
        embeddings: args.values.map(() => Array.from({ length: 1536 }, () => 0.1)),
      })) as never);
      configureGateway({
        embedding_model: 'openai:text-embedding-3-small',
        embedding_multimodal_model: 'voyage:voyage-multimodal-3',
        embedding_dimensions: 1536,
        env: { OPENAI_API_KEY: 'test-key', VOYAGE_API_KEY: 'test-key' },
      });
    });

    afterEach(() => {
      installFaultHook(undefined);
      globalThis.fetch = origFetch;
      __setEmbedTransportForTests(null);
      __setGenerateTextTransportForTests(null);
      resetGateway();
    });

    afterAll(async () => {
      await withEnv(env(), async () => {
        await disposePersistenceConsumer(engine);
        await close();
      });
      rmSync(home, { recursive: true, force: true });
    }, 120_000);

    test('#13014 rows 1, 2, 4: managed image sync never steals an attachment row or purges its stored blob', () =>
      withEnv(env(), async () => {
        const personSlug = `people/alice-example-${randomUUID().slice(0, 6)}`;
        const imageRel = `${personSlug}/photo.png`;
        const { sourceId, root } = await setupManagedSource({
          [`${personSlug}.md`]: '---\ntype: person\ntitle: Alice Example\n---\n# Alice Example\n\nProfile note.\n',
        });
        expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('first_sync');
        const alice = (await engine.getPage(personSlug, { sourceId }))!;

        // Upload an attachment to Alice's page (storage_path = <personSlug>/photo.png).
        const uploadedBytes = pngWithTag('uploaded-alice-attachment');
        const uploadPath = join(home, `upload-${randomUUID().slice(0, 6)}`, 'photo.png');
        mkdirSync(join(uploadPath, '..'), { recursive: true });
        writeFileSync(uploadPath, uploadedBytes);
        const uploaded = await callOp('file_upload', sourceId, { path: uploadPath, page_slug: personSlug });
        expect(uploaded).toMatchObject({ status: 'uploaded', storage_path: imageRel });
        const expectedHash = sha(uploadedBytes);

        // Commit a DIFFERENT image at the exact colliding repo path and sync.
        const repoImageBytes = pngWithTag('repo-synced-image-bytes');
        writeRepoFile(root, imageRel, repoImageBytes);
        commit(root, 'add colliding image');
        const synced = await performManagedSync(engine, { sourceId, noPull: true });
        expect(synced.status).toBe('synced');
        expect(synced.added).toBe(1);

        // Image page imported cleanly, while Alice's attachment row stayed intact.
        const imgPage = (await engine.getPage(imageRel, { sourceId }))!;
        expect(imgPage.type).toBe('image');
        const aliceFiles = (await callOp('file_list', sourceId, { slug: personSlug })) as unknown as Array<Record<string, unknown>>;
        expect(aliceFiles).toHaveLength(1);
        expect(aliceFiles[0]).toMatchObject({
          page_slug: personSlug,
          filename: 'photo.png',
          storage_path: imageRel,
          content_hash: expectedHash,
        });
        const [storedRow] = await engine.executeRaw<{ source_id: string; page_id: number; page_slug: string; content_hash: string }>(
          'SELECT source_id, page_id, page_slug, content_hash FROM files WHERE storage_path = $1',
          [imageRel],
        );
        expect(storedRow).toEqual({
          source_id: sourceId,
          page_id: alice.id,
          page_slug: personSlug,
          content_hash: expectedHash,
        });

        // Row 1: purging the image page must NOT delete Alice's files row or blob!
        const imgSnapshot = await engine.readPageSnapshot(imageRel, { sourceId, includeDeleted: true });
        const purged = await callOp('delete_page', sourceId, {
          slug: imageRel,
          purge: true,
          request_id: randomUUID(),
          expected_revision: imgSnapshot!.revision,
        });
        expect(purged.status).toBe('purged');
        expect(purged.purge.removed.files).toBe(0);
        expect(purged.purge.blobs_deleted).toBe(0);
        expect(existsSync(join(storageDir, imageRel))).toBe(true);
        expect(readFileSync(join(storageDir, imageRel))).toEqual(uploadedBytes);
        const aliceFilesAfterPurge = (await callOp('file_list', sourceId, { slug: personSlug })) as unknown as Array<Record<string, unknown>>;
        expect(aliceFilesAfterPurge).toHaveLength(1);
        expect(aliceFilesAfterPurge[0]!.content_hash).toBe(expectedHash);

        // Row 4: second colliding attachment on Alice's page; sync colliding repo image, git rm, sync, and retention-purge.
        const diagramRel = `${personSlug}/diagram.png`;
        const diagramBytes = pngWithTag('uploaded-alice-diagram');
        const diagramUploadPath = join(home, `upload-${randomUUID().slice(0, 6)}`, 'diagram.png');
        mkdirSync(join(diagramUploadPath, '..'), { recursive: true });
        writeFileSync(diagramUploadPath, diagramBytes);
        const diagramUploaded = await callOp('file_upload', sourceId, { path: diagramUploadPath, page_slug: personSlug });
        expect(diagramUploaded).toMatchObject({ status: 'uploaded', storage_path: diagramRel });
        const diagramHash = sha(diagramBytes);

        writeRepoFile(root, diagramRel, pngWithTag('repo-colliding-diagram'));
        commit(root, 'add colliding diagram image');
        const synced2 = await performManagedSync(engine, { sourceId, noPull: true });
        expect(synced2.status).toBe('synced');
        expect(synced2.added).toBe(1);
        git(root, 'rm', '-q', diagramRel);
        commit(root, 'remove colliding diagram image');
        const removed2 = await performManagedSync(engine, { sourceId, noPull: true });
        expect(removed2.status).toBe('synced');
        expect(removed2.deleted).toBe(1);
        const purgedDeleted = await purgeDeletedPagesCoordinated(engine, 0);
        expect(purgedDeleted.count).toBeGreaterThanOrEqual(1);
        expect(existsSync(join(storageDir, diagramRel))).toBe(true);
        expect(readFileSync(join(storageDir, diagramRel))).toEqual(diagramBytes);
        const [rowAfterRetention] = await engine.executeRaw<{ page_id: number; page_slug: string; content_hash: string }>(
          'SELECT page_id, page_slug, content_hash FROM files WHERE storage_path = $1',
          [diagramRel],
        );
        expect(rowAfterRetention).toEqual({ page_id: alice.id, page_slug: personSlug, content_hash: diagramHash });
      }), 240_000);

    test('#13014 row 3 & remote=true: remote file_upload survives image re-sync after modification and image purge', () =>
      withEnv(env(), async () => {
        const personSlug = `people/bob-example-${randomUUID().slice(0, 6)}`;
        const imageRel = `${personSlug}/tiny.avif`;
        const fixtureBytes = readFileSync('test/fixtures/images/tiny.avif');
        const repoV1 = readFileSync('test/fixtures/images/tiny.avif');
        const { sourceId, root } = await setupManagedSource({
          [`${personSlug}.md`]: '---\ntype: person\ntitle: Bob Example\n---\n# Bob Example\n\nProfile.\n',
        });
        expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('first_sync');
        const bob = (await engine.getPage(personSlug, { sourceId }))!;

        // Remote caller (remote=true) uploads test/fixtures/images/tiny.avif (inside cwd) to Bob's page first.
        const uploaded = await callOp('file_upload', sourceId, { path: 'test/fixtures/images/tiny.avif', page_slug: personSlug }, true);
        expect(uploaded).toMatchObject({ status: 'uploaded', storage_path: imageRel });
        const uploadedHash = sha(fixtureBytes);

        // Adding a colliding repo image at Bob's attachment path must not steal Bob's remote-uploaded attachment.
        writeRepoFile(root, imageRel, repoV1);
        const personPngSlug = `people/carol-example-${randomUUID().slice(0, 6)}`;
        const pngRel = `${personPngSlug}/photo.png`;
        writeRepoFile(root, `${personPngSlug}.md`, '---\ntype: person\ntitle: Carol Example\n---\n# Carol Example\n\nProfile.\n');
        commit(root, 'add colliding bob repo image and carol profile');
        expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
        const carol = (await engine.getPage(personPngSlug, { sourceId }))!;

        // Upload Carol's attachment first, then add and later modify a colliding repo image at the same key (Row 3).
        const carolAttachment = pngWithTag('carol-uploaded-photo');
        const uploadPath = join(home, `carol-${randomUUID().slice(0, 6)}`, 'photo.png');
        mkdirSync(join(uploadPath, '..'), { recursive: true });
        writeFileSync(uploadPath, carolAttachment);
        await callOp('file_upload', sourceId, { path: uploadPath, page_slug: personPngSlug });
        const carolHash = sha(carolAttachment);

        writeRepoFile(root, pngRel, pngWithTag('repo-v1'));
        commit(root, 'add colliding carol repo image v1');
        expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');

        // Now modify the repo image and sync again (Row 3): must NOT steal Carol's attachment row!
        writeRepoFile(root, pngRel, pngWithTag('repo-v2-modified'));
        commit(root, 'modify repo image v2');
        const resynced = await performManagedSync(engine, { sourceId, noPull: true });
        expect(resynced.status).toBe('synced');
        expect(resynced.modified).toBe(1);

        // Both remote=true and local file_list still show Carol's attachment, and Bob's remote-uploaded attachment is intact.
        const remoteCarol = (await callOp('file_list', sourceId, { slug: personPngSlug }, true)) as unknown as Array<Record<string, unknown>>;
        expect(remoteCarol).toHaveLength(1);
        expect(remoteCarol[0]).toMatchObject({ page_slug: personPngSlug, storage_path: pngRel, content_hash: carolHash });
        const remoteBob = (await callOp('file_list', sourceId, { slug: personSlug }, true)) as unknown as Array<Record<string, unknown>>;
        expect(remoteBob).toHaveLength(1);
        expect(remoteBob[0]).toMatchObject({ page_slug: personSlug, storage_path: imageRel, content_hash: uploadedHash });
        const [carolRow] = await engine.executeRaw<{ page_id: number; content_hash: string }>(
          'SELECT page_id, content_hash FROM files WHERE storage_path = $1',
          [pngRel],
        );
        expect(carolRow).toEqual({ page_id: carol.id, content_hash: carolHash });
        const [bobRow] = await engine.executeRaw<{ page_id: number; content_hash: string }>(
          'SELECT page_id, content_hash FROM files WHERE storage_path = $1',
          [imageRel],
        );
        expect(bobRow).toEqual({ page_id: bob.id, content_hash: uploadedHash });

        // Purging the image page leaves Carol's attachment & blob intact, while purging Carol removes her own attachment & blob.
        const imgSnap = await engine.readPageSnapshot(pngRel, { sourceId, includeDeleted: true });
        const purgedImg = await callOp('delete_page', sourceId, {
          slug: pngRel,
          purge: true,
          request_id: randomUUID(),
          expected_revision: imgSnap!.revision,
        });
        expect(purgedImg.purge.blobs_deleted).toBe(0);
        expect(readFileSync(join(storageDir, pngRel))).toEqual(carolAttachment);

        const carolSnap = await engine.readPageSnapshot(personPngSlug, { sourceId, includeDeleted: true });
        const purgedCarol = await callOp('delete_page', sourceId, {
          slug: personPngSlug,
          purge: true,
          request_id: randomUUID(),
          expected_revision: carolSnap!.revision,
        });
        expect(purgedCarol.purge.removed.files).toBe(1);
        expect(purgedCarol.purge.blobs_deleted).toBe(1);
        expect(existsSync(join(storageDir, pngRel))).toBe(false);
      }), 240_000);

    test('#13014 rows 5, 6, 7 & cross-source: classic importImageFile, embedStaleImages, unbound/legacy/git rows, cross-source isolation, and control update', () =>
      withEnv(env(), async () => {
        const srcA = await setupClassicSource();
        const srcB = await setupClassicSource();

        // Cross-source attachment protection: srcA uploads attachment at people/cross-example/photo.png;
        // srcB imports an image at the exact same relative path.
        const crossSlug = `people/cross-example-${randomUUID().slice(0, 6)}`;
        const crossPath = `${crossSlug}/photo.png`;
        await engine.putPage(crossSlug, { type: 'person', title: 'Cross Example', compiled_truth: 'A', timeline: '' }, { sourceId: srcA.sourceId });
        const crossPageA = (await engine.getPage(crossSlug, { sourceId: srcA.sourceId }))!;
        const attBytes = pngWithTag('cross-source-attachment');
        const attFile = join(home, `cross-${randomUUID().slice(0, 6)}`, 'photo.png');
        mkdirSync(join(attFile, '..'), { recursive: true });
        writeFileSync(attFile, attBytes);
        await callOp('file_upload', srcA.sourceId, { path: attFile, page_slug: crossSlug });
        const attHash = sha(attBytes);

        const imgBFile = join(srcB.root, crossPath);
        writeRepoFile(srcB.root, crossPath, pngWithTag('src-b-image'));
        const resB = await importImageFile(engine, imgBFile, crossPath, { sourceId: srcB.sourceId, noEmbed: true });
        expect(resB.status).toBe('imported');
        const [crossRow] = await engine.executeRaw<{ source_id: string; page_id: number; page_slug: string; content_hash: string }>(
          'SELECT source_id, page_id, page_slug, content_hash FROM files WHERE storage_path = $1',
          [crossPath],
        );
        expect(crossRow).toEqual({
          source_id: srcA.sourceId,
          page_id: crossPageA.id,
          page_slug: crossSlug,
          content_hash: attHash,
        });

        // Cross-source synced image isolation: srcA imports photos/shared.png, then srcB imports photos/shared.png.
        const sharedRel = `photos/shared-${randomUUID().slice(0, 6)}.png`;
        const sharedA = pngWithTag('shared-a');
        writeRepoFile(srcA.root, sharedRel, sharedA);
        expect((await importImageFile(engine, join(srcA.root, sharedRel), sharedRel, { sourceId: srcA.sourceId, noEmbed: true })).status).toBe('imported');
        const sharedPageA = (await engine.getPage(sharedRel, { sourceId: srcA.sourceId }))!;
        writeRepoFile(srcB.root, sharedRel, pngWithTag('shared-b'));
        expect((await importImageFile(engine, join(srcB.root, sharedRel), sharedRel, { sourceId: srcB.sourceId, noEmbed: true })).status).toBe('imported');
        const [sharedRow] = await engine.executeRaw<{ source_id: string; page_id: number; content_hash: string }>(
          'SELECT source_id, page_id, content_hash FROM files WHERE storage_path = $1',
          [sharedRel],
        );
        expect(sharedRow).toEqual({ source_id: srcA.sourceId, page_id: sharedPageA.id, content_hash: sha(sharedA) });

        // Row 6 (embed --stale --images) & Row 5 (classic purgeDeletedPages): rebuilding a stale image never steals an attachment.
        const staleSlug = `people/stale-example-${randomUUID().slice(0, 6)}`;
        const staleRel = `${staleSlug}/photo.png`;
        await engine.putPage(staleSlug, { type: 'person', title: 'Stale Example', compiled_truth: 'S', timeline: '' }, { sourceId: srcA.sourceId });
        const stalePerson = (await engine.getPage(staleSlug, { sourceId: srcA.sourceId }))!;
        const staleAttBytes = pngWithTag('stale-attachment');
        const staleAttFile = join(home, `stale-${randomUUID().slice(0, 6)}`, 'photo.png');
        mkdirSync(join(staleAttFile, '..'), { recursive: true });
        writeFileSync(staleAttFile, staleAttBytes);
        await callOp('file_upload', srcA.sourceId, { path: staleAttFile, page_slug: staleSlug });

        writeRepoFile(srcA.root, staleRel, pngWithTag('stale-repo-img'));
        expect((await importImageFile(engine, join(srcA.root, staleRel), staleRel, { sourceId: srcA.sourceId, noEmbed: true })).status).toBe('imported');
        // Now run embedStaleImages to rebuild the vectorless image page: must still leave attachment untouched!
        const swept = await embedStaleImages(engine, { sourceId: srcA.sourceId, dryRun: false });
        expect(swept.rebuilt).toBeGreaterThanOrEqual(1);
        const [staleRowAfterEmbed] = await engine.executeRaw<{ page_id: number; page_slug: string; content_hash: string }>(
          'SELECT page_id, page_slug, content_hash FROM files WHERE storage_path = $1',
          [staleRel],
        );
        expect(staleRowAfterEmbed).toEqual({ page_id: stalePerson.id, page_slug: staleSlug, content_hash: sha(staleAttBytes) });

        // Row 5 (classic purgeDeletedPages): soft-deleting and purging the image page leaves the attachment bound to stalePerson!
        await engine.softDeletePage(staleRel, { sourceId: srcA.sourceId });
        await engine.purgeDeletedPages(0);
        const [staleRowAfterClassicPurge] = await engine.executeRaw<{ page_id: number; page_slug: string; content_hash: string }>(
          'SELECT page_id, page_slug, content_hash FROM files WHERE storage_path = $1',
          [staleRel],
        );
        expect(staleRowAfterClassicPurge).toEqual({ page_id: stalePerson.id, page_slug: staleSlug, content_hash: sha(staleAttBytes) });

        // Unbound (page_id IS NULL) legacy attachment, git-lane upload-raw row, and corrupt #2339 string-scalar metadata row are all protected.
        const unboundSlug = `people/unbound-${randomUUID().slice(0, 6)}`;
        const unboundRel = `${unboundSlug}/photo.png`;
        await executeRawJsonb(
          engine,
          `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
           VALUES ($1, $2, NULL, 'photo.png', $3, 'image/png', 12, 'unbound-hash', $4::jsonb)`,
          [srcA.sourceId, unboundSlug, unboundRel],
          [{}],
        );
        writeRepoFile(srcA.root, unboundRel, pngWithTag('unbound-collision-img'));
        expect((await importImageFile(engine, join(srcA.root, unboundRel), unboundRel, { sourceId: srcA.sourceId, noEmbed: true })).status).toBe('imported');
        const [unboundRow] = await engine.executeRaw<{ page_id: number | null; page_slug: string; content_hash: string }>(
          'SELECT page_id, page_slug, content_hash FROM files WHERE storage_path = $1',
          [unboundRel],
        );
        expect(unboundRow).toEqual({ page_id: null, page_slug: unboundSlug, content_hash: 'unbound-hash' });

        // Git-lane upload-raw attachment (metadata.storage = 'git') and #2339 string-scalar metadata row are protected.
        const gitRawRel = `people/gitraw-${randomUUID().slice(0, 6)}/photo.png`;
        await executeRawJsonb(
          engine,
          `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
           VALUES ($1, $2, NULL, 'photo.png', $2, 'image/png', 12, 'gitraw-hash', $3::jsonb)`,
          [srcA.sourceId, gitRawRel],
          [{ storage: 'git' }],
        );
        writeRepoFile(srcA.root, gitRawRel, pngWithTag('gitraw-collision-img'));
        expect((await importImageFile(engine, join(srcA.root, gitRawRel), gitRawRel, { sourceId: srcA.sourceId, noEmbed: true })).status).toBe('imported');
        const [gitRawRow] = await engine.executeRaw<{ page_id: number | null; content_hash: string }>(
          'SELECT page_id, content_hash FROM files WHERE storage_path = $1',
          [gitRawRel],
        );
        expect(gitRawRow).toEqual({ page_id: null, content_hash: 'gitraw-hash' });

        const scalarRel = `people/scalar-${randomUUID().slice(0, 6)}/photo.png`;
        await engine.executeRaw(
          `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
           VALUES ($1, $2, NULL, 'photo.png', $2, 'image/png', 12, 'scalar-hash', '"{\\\"storage\\\":\\\"local\\\"}"'::jsonb)`,
          [srcA.sourceId, scalarRel],
        );
        writeRepoFile(srcA.root, scalarRel, pngWithTag('scalar-collision-img'));
        expect((await importImageFile(engine, join(srcA.root, scalarRel), scalarRel, { sourceId: srcA.sourceId, noEmbed: true })).status).toBe('imported');
        const [scalarRow] = await engine.executeRaw<{ page_id: number | null; content_hash: string }>(
          'SELECT page_id, content_hash FROM files WHERE storage_path = $1',
          [scalarRel],
        );
        expect(scalarRow).toEqual({ page_id: null, content_hash: 'scalar-hash' });

        // Row 7 (control): an uncontested image updates its own image_import files row in place when its bytes change,
        // while an unmarked legacy metadata = {} row is never overwritten (indistinguishable from a pre-#4910 upload).
        const ctrlRel = `photos/control-${randomUUID().slice(0, 6)}.png`;
        const ctrlV1 = pngWithTag('ctrl-v1');
        const ctrlV2 = pngWithTag('ctrl-v2');
        writeRepoFile(srcA.root, ctrlRel, ctrlV1);
        expect((await importImageFile(engine, join(srcA.root, ctrlRel), ctrlRel, { sourceId: srcA.sourceId, noEmbed: true })).status).toBe('imported');
        writeRepoFile(srcA.root, ctrlRel, ctrlV2);
        expect((await importImageFile(engine, join(srcA.root, ctrlRel), ctrlRel, { sourceId: srcA.sourceId, noEmbed: true })).status).toBe('imported');
        const ctrlFile = await engine.getFile(srcA.sourceId, ctrlRel);
        expect(ctrlFile).not.toBeNull();
        expect(ctrlFile!.content_hash).toBe(sha(ctrlV2));
        expect(ctrlFile!.size_bytes).toBe(ctrlV2.length);
        // Simulate an unmarked legacy metadata = {} row on the same image path: subsequent re-import leaves it untouched.
        const ctrlV3 = pngWithTag('ctrl-v3');
        await executeRawJsonb(engine, 'UPDATE files SET metadata = $2::jsonb WHERE storage_path = $1', [ctrlRel], [{}]);
        writeRepoFile(srcA.root, ctrlRel, ctrlV3);
        expect((await importImageFile(engine, join(srcA.root, ctrlRel), ctrlRel, { sourceId: srcA.sourceId, noEmbed: true })).status).toBe('imported');
        const ctrlLegacy = await engine.getFile(srcA.sourceId, ctrlRel);
        expect(ctrlLegacy!.content_hash).toBe(sha(ctrlV2));
        expect(ctrlLegacy!.size_bytes).toBe(ctrlV2.length);
      }), 240_000);

    test('#13014 defense-in-depth: purging a synced image page deletes its DB files row without deleting an unrelated storage-backend object', () =>
      withEnv(env(), async () => {
        const soloRel = `photos/solo-${randomUUID().slice(0, 6)}.png`;
        const { sourceId } = await setupManagedSource({
          [soloRel]: pngWithTag('solo-repo-image'),
        });
        expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('first_sync');
        // Place an unrelated object in the local storage backend at the same path.
        const unrelatedBlob = Buffer.from('unrelated-storage-blob');
        mkdirSync(join(storageDir, soloRel, '..'), { recursive: true });
        writeFileSync(join(storageDir, soloRel), unrelatedBlob);

        const snap = await engine.readPageSnapshot(soloRel, { sourceId, includeDeleted: true });
        const reqId = randomUUID();
        const purged = await callOp('delete_page', sourceId, {
          slug: soloRel,
          purge: true,
          request_id: reqId,
          expected_revision: snap!.revision,
        });
        expect(purged.status).toBe('purged');
        expect(purged.purge.removed.files).toBe(1);
        expect(purged.purge.blobs_deleted).toBe(0);
        // The synced image file itself is still on disk in the repo, so file_blobs must report it as incomplete
        // (and survive replay without in-memory purgeContext) while leaving the unrelated backend object untouched.
        expect(purged.purge.blobs_remaining).toEqual([soloRel]);
        const stores = (purged.receipt?.stores ?? []) as Array<{ store: string; status: string; items?: string[] }>;
        expect(stores.find(s => s.store === 'file_blobs')).toMatchObject({
          store: 'file_blobs',
          status: 'incomplete',
          items: [soloRel],
        });
        expect(purged.receipt?.completion).toBe('incomplete');
        expect(purged.receipt?.exit_code).toBe(75);
        expect(await engine.getFile(sourceId, soloRel)).toBeNull();
        expect(readFileSync(join(storageDir, soloRel))).toEqual(unrelatedBlob);

        // Cross-process replay (no in-memory purgeContext / purgeReceipts cache) must still report the surviving image.
        const [reqRow] = await engine.executeRaw<{ outcome: Record<string, unknown> }>(
          'SELECT outcome FROM persistence_requests WHERE source_id = $1 AND request_id = $2::uuid',
          [sourceId, reqId],
        );
        const replayCtx = { engine, config: { engine: backend, embedding_disabled: true, storage: { type: 'local', path: storageDir } } as never };
        const replayedStillOnDisk = await finishPagePurge(replayCtx, {
          ...reqRow!.outcome,
          status: 'purged',
          source_id: sourceId,
          slug: soloRel,
          request_id: randomUUID(),
        }) as Record<string, any>;
        expect(replayedStillOnDisk.purge.blobs_remaining).toEqual([soloRel]);
        const replayStores1 = (replayedStillOnDisk.receipt?.stores ?? []) as Array<{ store: string; status: string; items?: string[] }>;
        expect(replayStores1.find(s => s.store === 'file_blobs')).toMatchObject({
          store: 'file_blobs',
          status: 'incomplete',
          items: [soloRel],
        });
        expect(readFileSync(join(storageDir, soloRel))).toEqual(unrelatedBlob);

        // Same defense-in-depth for an explicit storage:'git' row: DB row removed, unrelated storage object untouched.
        const gitSlug = `notes/git-only-${randomUUID().slice(0, 6)}`;
        const gitPath = `${gitSlug}/raw.bin`;
        const { sourceId: gitSrc } = await setupManagedSource({
          [`${gitSlug}.md`]: '---\ntype: note\ntitle: Git Raw\n---\n# Git Raw\n\nBody.\n',
        });
        expect((await performManagedSync(engine, { sourceId: gitSrc, noPull: true })).status).toBe('first_sync');
        const gitPage = (await engine.getPage(gitSlug, { sourceId: gitSrc }))!;
        await engine.upsertFile({
          source_id: gitSrc,
          page_slug: gitSlug,
          page_id: gitPage.id,
          filename: 'raw.bin',
          storage_path: gitPath,
          mime_type: 'application/octet-stream',
          size_bytes: 12,
          content_hash: sha('git-raw-bytes'),
          metadata: { storage: 'git' },
        });
        const unrelatedGitBlob = Buffer.from('unrelated-git-slot-blob');
        mkdirSync(join(storageDir, gitPath, '..'), { recursive: true });
        writeFileSync(join(storageDir, gitPath), unrelatedGitBlob);
        const gitSnap = await engine.readPageSnapshot(gitSlug, { sourceId: gitSrc, includeDeleted: true });
        const purgedGit = await callOp('delete_page', gitSrc, {
          slug: gitSlug,
          purge: true,
          request_id: randomUUID(),
          expected_revision: gitSnap!.revision,
        });
        expect(purgedGit.status).toBe('purged');
        expect(purgedGit.purge.removed.files).toBe(1);
        expect(purgedGit.purge.blobs_deleted).toBe(0);
        expect(purgedGit.purge.blobs_remaining).toEqual([gitPath]);
        const gitStores = (purgedGit.receipt?.stores ?? []) as Array<{ store: string; status: string; items?: string[] }>;
        expect(gitStores.find(s => s.store === 'file_blobs')).toMatchObject({
          store: 'file_blobs',
          status: 'incomplete',
          items: [gitPath],
        });
        expect(await engine.getFile(gitSrc, gitPath)).toBeNull();
        expect(readFileSync(join(storageDir, gitPath))).toEqual(unrelatedGitBlob);
      }), 180_000);

    test('#13009 row 7: managed multimodal image rename preserves user attachments and page-id/slug rows across purge while updating the image row cleanly', () =>
      withEnv(env(), async () => {
        const tag = randomUUID().slice(0, 6);
        const oldRel = `notes/moved-${tag}.png`;
        const newRel = `notes/archived-${tag}.png`;
        const imgBytes = pngWithTag(`rename-img-${tag}`);
        const { sourceId, root } = await setupManagedSource({
          'notes/plain.md': '---\ntype: note\ntitle: Plain\n---\n# Plain\n\nLinks to image.\n',
          [oldRel]: imgBytes,
        });
        expect((await performManagedSync(engine, { sourceId, noPull: true })).added).toBe(2);
        const oldPage = (await engine.getPage(oldRel, { sourceId }))!;
        const plainPage = (await engine.getPage('notes/plain', { sourceId }))!;

        // Attach TWO user files to the synced image page (a PDF and an image attachment).
        const pdfBytes = Buffer.from(`pdf-attachment-bytes-${tag}`);
        const extraPngBytes = pngWithTag(`extra-attachment-${tag}`);
        const uploadDir = join(home, `rename-uploads-${tag}`);
        mkdirSync(uploadDir, { recursive: true });
        const pdfPath = join(uploadDir, 'caption.pdf');
        const extraPngPath = join(uploadDir, 'extra.png');
        writeFileSync(pdfPath, pdfBytes);
        writeFileSync(extraPngPath, extraPngBytes);
        await callOp('file_upload', sourceId, { path: pdfPath, page_slug: oldRel });
        await callOp('file_upload', sourceId, { path: extraPngPath, page_slug: oldRel });

        // Attach page-id-keyed and slug-keyed user rows to the image page.
        await engine.transaction(tx => withCoordinatedWrite(tx, [sourceId], async () => {
          await executeRawJsonb(
            tx,
            'INSERT INTO raw_data (page_id, source, data) VALUES ($1, $2, $3::jsonb)',
            [oldPage.id, 'manual-note'],
            [{ caption: 'preserve-me' }],
          );
          await tx.executeRaw(
            "INSERT INTO takes (page_id, row_num, claim, kind, holder) VALUES ($1, 1, 'Important take on image', 'take', 'brain')",
            [oldPage.id],
          );

          await tx.addLink('notes/plain', oldRel, 'see photo', 'related', 'manual', 'notes/plain', 'body', {
            fromSourceId: sourceId, toSourceId: sourceId, originSourceId: sourceId,
          });
          await tx.executeRaw(
            "INSERT INTO timeline_entries (page_id, date, summary, source) VALUES ($1, '2025-05-01', 'Captured at launch', 'manual')",
            [oldPage.id],
          );
          await tx.executeRaw(
            "INSERT INTO facts (source_id, entity_slug, fact, source, visibility, source_markdown_slug, confidence) VALUES ($1, $2, 'Captured on film', 'manual', 'world', $2, 0.9)",
            [sourceId, oldRel],
          );
          await tx.executeRaw(
            "INSERT INTO page_aliases (source_id, alias_norm, slug, origin) VALUES ($1, $2, $3, 'frontmatter')",
            [sourceId, `hero photo ${tag}`, oldRel],
          );
        }, TEST_WRITE_ATTRIBUTION));

        // Rename the image in Git and sync.
        git(root, 'mv', oldRel, newRel);
        commit(root, 'rename synced image');
        const renamed = await performManagedSync(engine, { sourceId, noPull: true });
        expect(renamed.status).toBe('synced');
        expect(renamed.renamed).toBe(1);

        // The renamed image keeps the SAME page id, and no soft-deleted page remains at the old slug.
        const newPage = (await engine.getPage(newRel, { sourceId }))!;
        expect(newPage).not.toBeNull();
        expect(newPage.id).toBe(oldPage.id);
        expect(newPage.title).toBe(`archived-${tag}.png`);
        expect(newPage.source_path).toBe(newRel);
        expect(await engine.getPage(oldRel, { sourceId, includeDeleted: true })).toBeNull();
        expect(await engine.resolveSlugWithAlias(oldRel, sourceId)).toBe(newRel);

        // Files: both user attachments moved to newRel, image's own row moved cleanly to newRel, and stale oldRel row is gone.
        const pageFiles = await engine.listFilesForPage(newPage.id);
        expect(pageFiles.map(f => [f.filename, f.page_slug, f.storage_path]).sort()).toEqual([
          [`archived-${tag}.png`, newRel, newRel],
          ['caption.pdf', newRel, `${oldRel}/caption.pdf`],
          ['extra.png', newRel, `${oldRel}/extra.png`],
        ]);
        expect(await engine.getFile(sourceId, oldRel)).toBeNull();

        // Both local and remote=true file_list see all 3 files under newRel and 0 under oldRel.
        for (const remote of [false, true]) {
          const listedNew = (await callOp('file_list', sourceId, { slug: newRel }, remote)) as unknown as Array<{ filename: string }>;
          expect(listedNew.map(f => f.filename).sort()).toEqual([`archived-${tag}.png`, 'caption.pdf', 'extra.png']);
          const listedOld = (await callOp('file_list', sourceId, { slug: oldRel }, remote)) as unknown as Array<{ filename: string }>;
          expect(listedOld).toEqual([]);
        }

        // Subsequent coordinated purge of deleted pages leaves this source's renamed page, attachments, blobs, and user rows intact!
        expect(await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages WHERE source_id = $1 AND deleted_at IS NOT NULL', [sourceId])).toEqual([{ n: 0 }]);
        await purgeDeletedPagesCoordinated(engine, 0);
        expect(await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages WHERE source_id = $1 AND deleted_at IS NOT NULL', [sourceId])).toEqual([{ n: 0 }]);
        expect(readFileSync(join(storageDir, `${oldRel}/caption.pdf`))).toEqual(pdfBytes);
        expect(readFileSync(join(storageDir, `${oldRel}/extra.png`))).toEqual(extraPngBytes);
        expect((await engine.listFilesForPage(newPage.id)).map(f => f.filename).sort()).toEqual([
          `archived-${tag}.png`, 'caption.pdf', 'extra.png',
        ]);
        expect(await engine.executeRaw('SELECT source FROM raw_data WHERE page_id = $1', [newPage.id])).toEqual([{ source: 'manual-note' }]);
        expect(await engine.executeRaw('SELECT claim FROM takes WHERE page_id = $1', [newPage.id])).toEqual([{ claim: 'Important take on image' }]);
        expect(await engine.executeRaw('SELECT from_page_id FROM links WHERE to_page_id = $1', [newPage.id])).toEqual([{ from_page_id: plainPage.id }]);
        expect(await engine.executeRaw('SELECT summary FROM timeline_entries WHERE page_id = $1', [newPage.id])).toEqual([{ summary: 'Captured at launch' }]);
        expect(await engine.executeRaw('SELECT entity_slug FROM facts WHERE source_id = $1 AND fact = $2', [sourceId, 'Captured on film'])).toEqual([{ entity_slug: newRel }]);
        expect(await engine.executeRaw('SELECT slug FROM page_aliases WHERE source_id = $1 AND alias_norm = $2', [sourceId, `hero photo ${tag}`])).toEqual([{ slug: newRel }]);

        // Doctor image_assets reports no vanished image at the old path.
        const imgCheck = (await buildChecks(engine, [])).find(c => c.name === 'image_assets')!;
        expect(imgCheck.message).not.toContain(oldRel);
      }), 240_000);

    test('#13009 row 7 + #13014 combined: renaming an image onto a path occupied by another page\'s attachment preserves both pages\' attachments, and chained renames + legacy metadata work cleanly', () =>
      withEnv(env(), async () => {
        const tag = randomUUID().slice(0, 6);
        const personSlug = `people/dana-example-${tag}`;
        const collidingRel = `${personSlug}/photo.png`;
        const startRel = `notes/step1-${tag}.png`;
        const midRel = `notes/step2-${tag}.png`;

        const { sourceId, root } = await setupManagedSource({
          [`${personSlug}.md`]: '---\ntype: person\ntitle: Dana Example\n---\n# Dana Example\n\nProfile.\n',
          [startRel]: pngWithTag(`chain-${tag}`),
        });
        expect((await performManagedSync(engine, { sourceId, noPull: true })).added).toBe(2);
        const dana = (await engine.getPage(personSlug, { sourceId }))!;
        const imgPage = (await engine.getPage(startRel, { sourceId }))!;

        // Upload attachment to Dana (colliding key) AND attachment to startRel image.
        const danaBytes = pngWithTag(`dana-att-${tag}`);
        const imgAttBytes = Buffer.from(`img-att-${tag}`);
        const uploadDir = join(home, `combo-${tag}`);
        mkdirSync(uploadDir, { recursive: true });
        const danaFile = join(uploadDir, 'photo.png');
        const imgAttFile = join(uploadDir, 'notes.pdf');
        writeFileSync(danaFile, danaBytes);
        writeFileSync(imgAttFile, imgAttBytes);
        await callOp('file_upload', sourceId, { path: danaFile, page_slug: personSlug });
        await callOp('file_upload', sourceId, { path: imgAttFile, page_slug: startRel });

        // Rename 1: step1 -> step2 (cleans image_import repo row, preserves notes.pdf).
        git(root, 'mv', startRel, midRel);
        commit(root, 'rename step1 -> step2');
        expect((await performManagedSync(engine, { sourceId, noPull: true })).renamed).toBe(1);
        expect(await engine.getFile(sourceId, startRel)).toBeNull();
        expect((await engine.listFilesForPage(imgPage.id)).map(f => [f.filename, f.page_slug]).sort()).toEqual([
          ['notes.pdf', midRel],
          [`step2-${tag}.png`, midRel],
        ]);

        // Rename 2: step2 -> people/dana-example-<tag>/photo.png (collides with Dana's uploaded photo.png!).
        mkdirSync(join(root, personSlug), { recursive: true });
        git(root, 'mv', midRel, collidingRel);
        commit(root, 'rename step2 -> colliding path');
        expect((await performManagedSync(engine, { sourceId, noPull: true })).renamed).toBe(1);

        // Run purge-deleted: nothing lost!
        await purgeDeletedPagesCoordinated(engine, 0);

        // Dana's photo.png row and blob are 100% untouched.
        const [danaRow] = await engine.executeRaw<{ page_id: number; page_slug: string; content_hash: string }>(
          'SELECT page_id, page_slug, content_hash FROM files WHERE storage_path = $1',
          [collidingRel],
        );
        expect(danaRow).toEqual({ page_id: dana.id, page_slug: personSlug, content_hash: sha(danaBytes) });
        expect(readFileSync(join(storageDir, collidingRel))).toEqual(danaBytes);

        // Renamed image page keeps its page id and its notes.pdf attachment, and stale midRel row is gone.
        const finalImg = (await engine.getPage(collidingRel, { sourceId }))!;
        expect(finalImg.id).toBe(imgPage.id);
        expect(await engine.getFile(sourceId, midRel)).toBeNull();
        expect((await engine.listFilesForPage(finalImg.id)).map(f => [f.filename, f.page_slug, f.storage_path])).toEqual([
          ['notes.pdf', collidingRel, `${startRel}/notes.pdf`],
        ]);
        expect(readFileSync(join(storageDir, `${startRel}/notes.pdf`))).toEqual(imgAttBytes);

        // Purging the renamed colliding image removes only its own notes.pdf attachment; Dana's photo.png survives intact.
        const finalSnap = await engine.readPageSnapshot(collidingRel, { sourceId, includeDeleted: true });
        const purgedFinal = await callOp('delete_page', sourceId, {
          slug: collidingRel,
          purge: true,
          request_id: randomUUID(),
          expected_revision: finalSnap!.revision,
        });
        expect(purgedFinal.status).toBe('purged');
        expect(purgedFinal.purge.removed.files).toBe(1);
        expect(purgedFinal.purge.blobs_deleted).toBe(1);
        expect(existsSync(join(storageDir, `${startRel}/notes.pdf`))).toBe(false);
        expect(readFileSync(join(storageDir, collidingRel))).toEqual(danaBytes);
        const [danaRowAfter] = await engine.executeRaw<{ page_id: number; page_slug: string; content_hash: string }>(
          'SELECT page_id, page_slug, content_hash FROM files WHERE storage_path = $1',
          [collidingRel],
        );
        expect(danaRowAfter).toEqual({ page_id: dana.id, page_slug: personSlug, content_hash: sha(danaBytes) });

        // Chained rename onto a legacy unmarked ({}) upload attached to the SAME image page:
        // a.png (with legacy {} upload at a.png/extra.png) -> b.png -> a.png/extra.png -> c.png
        // must never overwrite the upload's hash/size/metadata or delete its files row on the next rename.
        const selfStart = `photos/self-leg-${tag}.png`;
        const selfMid = `photos/self-mid-${tag}.png`;
        const selfUploadKey = `${selfStart}/extra.png`;
        const selfEnd = `photos/self-end-${tag}.png`;
        const selfImgBytes = pngWithTag(`self-legacy-img-${tag}`);
        const selfUploadBytes = pngWithTag(`self-legacy-upload-${tag}`);
        const { sourceId: selfSrc, root: selfRoot } = await setupManagedSource({
          [selfStart]: selfImgBytes,
        });
        expect((await performManagedSync(engine, { sourceId: selfSrc, noPull: true })).status).toBe('first_sync');
        const selfPage = (await engine.getPage(selfStart, { sourceId: selfSrc }))!;
        await engine.upsertFile({
          source_id: selfSrc,
          page_slug: selfStart,
          page_id: selfPage.id,
          filename: 'extra.png',
          storage_path: selfUploadKey,
          mime_type: 'image/png',
          size_bytes: selfUploadBytes.length,
          content_hash: sha(selfUploadBytes),
          metadata: {},
        });
        // Rename 1: a.png -> b.png
        git(selfRoot, 'mv', selfStart, selfMid);
        commit(selfRoot, 'rename self image a -> b');
        expect((await performManagedSync(engine, { sourceId: selfSrc, noPull: true })).renamed).toBe(1);
        // Rename 2: b.png -> a.png/extra.png (collides with same page's legacy {} upload!)
        mkdirSync(join(selfRoot, selfStart), { recursive: true });
        git(selfRoot, 'mv', selfMid, selfUploadKey);
        commit(selfRoot, 'rename self image b -> a.png/extra.png');
        expect((await performManagedSync(engine, { sourceId: selfSrc, noPull: true })).renamed).toBe(1);
        const [afterCollide] = await engine.executeRaw<{ page_id: number; content_hash: string; size_bytes: number; metadata: Record<string, unknown> }>(
          'SELECT page_id, content_hash, size_bytes, metadata FROM files WHERE storage_path = $1',
          [selfUploadKey],
        );
        expect(Number(afterCollide?.page_id)).toBe(Number(selfPage.id));
        expect(afterCollide?.content_hash).toBe(sha(selfUploadBytes));
        expect(Number(afterCollide?.size_bytes)).toBe(selfUploadBytes.length);
        expect(afterCollide?.metadata?.storage_origin).not.toBe('image_import');
        // In-place byte edit while sitting at a.png/extra.png must ALSO leave the legacy {} upload untouched!
        writeRepoFile(selfRoot, selfUploadKey, pngWithTag(`self-legacy-img-v2-${tag}`));
        commit(selfRoot, 'edit self image in place at colliding legacy upload key');
        expect((await performManagedSync(engine, { sourceId: selfSrc, noPull: true })).modified).toBe(1);
        const [afterEdit] = await engine.executeRaw<{ content_hash: string; size_bytes: number; metadata: Record<string, unknown> }>(
          'SELECT content_hash, size_bytes, metadata FROM files WHERE storage_path = $1',
          [selfUploadKey],
        );
        expect(afterEdit?.content_hash).toBe(sha(selfUploadBytes));
        expect(Number(afterEdit?.size_bytes)).toBe(selfUploadBytes.length);
        expect(afterEdit?.metadata?.storage_origin).not.toBe('image_import');
        // Rename 3: a.png/extra.png -> c.png (must keep the user's legacy upload row intact!)
        git(selfRoot, 'mv', selfUploadKey, selfEnd);
        commit(selfRoot, 'rename self image a.png/extra.png -> c.png');
        expect((await performManagedSync(engine, { sourceId: selfSrc, noPull: true })).renamed).toBe(1);
        const [afterThird] = await engine.executeRaw<{ page_id: number; page_slug: string; content_hash: string; size_bytes: number }>(
          'SELECT page_id, page_slug, content_hash, size_bytes FROM files WHERE storage_path = $1',
          [selfUploadKey],
        );
        expect(Number(afterThird?.page_id)).toBe(Number(selfPage.id));
        expect(afterThird?.page_slug).toBe(selfEnd);
        expect(afterThird?.content_hash).toBe(sha(selfUploadBytes));
        expect(Number(afterThird?.size_bytes)).toBe(selfUploadBytes.length);
      }), 240_000);

    test('#13027 + rename edge guards: rename-back (A -> B -> A), mixed-case legacy page_id=NULL cleanup, protected-OCR rename refusal, and stale rename revision_conflict', () =>
      withEnv(env(), async () => {
        const tag = randomUUID().slice(0, 6);
        const pathA = `Notes/Back-${tag}.PNG`;
        const slugA = pathA.toLowerCase();
        const pathB = `Notes/Temp-${tag}.PNG`;
        const slugB = pathB.toLowerCase();
        const imgBytes = pngWithTag(`rename-back-${tag}`);

        const { sourceId, root } = await setupManagedSource({
          [pathA]: imgBytes,
        });
        expect((await performManagedSync(engine, { sourceId, noPull: true })).added).toBe(1);
        const origPage = (await engine.getPage(slugA, { sourceId }))!;
        expect(origPage.source_path).toBe(pathA);

        // Attach a user file and simulate a page_id=NULL image_import repo row at mixed-case pathA.
        const pdfBytes = Buffer.from(`back-pdf-${tag}`);
        const uploadDir = join(home, `back-${tag}`);
        mkdirSync(uploadDir, { recursive: true });
        const pdfFile = join(uploadDir, 'spec.pdf');
        writeFileSync(pdfFile, pdfBytes);
        await callOp('file_upload', sourceId, { path: pdfFile, page_slug: slugA });
        await engine.executeRaw(
          'UPDATE files SET page_id = NULL WHERE source_id = $1 AND storage_path = $2',
          [sourceId, pathA],
        );

        // Rename A -> B: cleans page_id=NULL mixed-case image_import repo row, preserves page.id and user attachment.
        git(root, 'mv', pathA, pathB);
        commit(root, 'rename A -> B');
        const moveAB = await performManagedSync(engine, { sourceId, noPull: true });
        expect(moveAB.status).toBe('synced');
        expect(moveAB.renamed).toBe(1);
        expect(moveAB.held ?? []).toEqual([]);
        expect(await engine.getFile(sourceId, pathA)).toBeNull();
        expect(await engine.getPage(slugA, { sourceId, includeDeleted: true })).toBeNull();
        const pageAtB = (await engine.getPage(slugB, { sourceId }))!;
        expect(pageAtB.id).toBe(origPage.id);

        // #13027: Rename back B -> A must succeed with 1 live page at A, 0 at B, zero file_drift/deleted_same holds!
        git(root, 'mv', pathB, pathA);
        commit(root, 'rename back B -> A');
        const moveBA = await performManagedSync(engine, { sourceId, noPull: true });
        expect(moveBA.status).toBe('synced');
        expect(moveBA.renamed).toBe(1);
        expect(moveBA.held ?? []).toEqual([]);
        const pageBackAtA = (await engine.getPage(slugA, { sourceId }))!;
        expect(pageBackAtA.id).toBe(origPage.id);
        expect(pageBackAtA.source_path).toBe(pathA);
        expect(await engine.getPage(slugB, { sourceId, includeDeleted: true })).toBeNull();
        expect(await engine.resolveSlugWithAlias(slugB, sourceId)).toBe(slugA);
        expect(await engine.resolveSlugWithAlias(slugA, sourceId)).toBe(slugA);
        expect(await engine.getFile(sourceId, pathB)).toBeNull();
        await purgeDeletedPagesCoordinated(engine, 0);
        expect((await engine.listFilesForPage(pageBackAtA.id)).map(f => [f.filename, f.page_slug]).sort()).toEqual([
          [`Back-${tag}.PNG`, slugA],
          ['spec.pdf', slugA],
        ]);
        expect(readFileSync(join(storageDir, `${slugA}/spec.pdf`))).toEqual(pdfBytes);

        // Stale rename source (mutated revision or pageId) refuses with revision_conflict before importing.
        const snapA = (await engine.readPageSnapshot(slugA, { sourceId, includeDeleted: true }))!;
        let staleErr: unknown;
        try {
          await prepareManagedSyncImage(
            engine,
            { source_id: sourceId, slug: slugB } as never,
            { content: imgBytes.toString('base64'), sourcePath: pathB, path: pathA, rawHash: sha(imgBytes) },
            {
              root,
              snapshot: null,
              renamedFrom: { slug: slugA, sourcePath: pathA, pageId: origPage.id, revision: 'stale-revision-id' },
              noEmbed: true,
              companyApproval: false,
              validate: async () => {},
              releaseHold: async () => {},
              recordProvenance: async () => {},
              refuse: (code, message) => Object.assign(new Error(message), { code }) as never,
            },
          );
        } catch (err) {
          staleErr = err;
        }
        expect((staleErr as { code?: string })?.code).toBe('revision_conflict');
        expect(snapA.revision).not.toBe('stale-revision-id');

        // Security regression (specialist-batched#2): renaming an unchanged image whose compiled_truth holds a protected
        // fence must be refused even when GBRAIN_EMBEDDING_IMAGE_OCR=true (never overwritten or sealed at the new slug).
        const protA = `notes/prot-a-${tag}.png`;
        const protB = `notes/prot-b-${tag}.png`;
        const protBytes = pngWithTag(`prot-ocr-${tag}`);
        writeRepoFile(root, protA, protBytes);
        commit(root, 'add image for protected OCR rename test');
        expect((await performManagedSync(engine, { sourceId, noPull: true })).added).toBe(1);
        await engine.transaction(tx => withCoordinatedWrite(tx, [sourceId], async () => {
          await tx.executeRaw(
            "UPDATE pages SET compiled_truth = '<!--- gbrain:facts:begin -->\nprotected claim\n<!--- gbrain:facts:end -->' WHERE source_id = $1 AND slug = $2",
            [sourceId, protA],
          );
        }, TEST_WRITE_ATTRIBUTION));
        const protPage = (await engine.readPageSnapshot(protA, { sourceId, includeDeleted: true }))!;
        // Keep sync provenance aligned with the seeded protected-OCR page so managed sync treats git mv as a rename.
        await engine.executeRaw(
          "UPDATE op_checkpoints SET completed_keys = jsonb_set(completed_keys, '{0,revision}', to_jsonb($2::text)) WHERE op = 'sync-import-provenance' AND (completed_keys->0->>'page_id')::bigint = $1",
          [protPage.page.id, protPage.revision],
        );
        let ocrCalls = 0;
        __setGenerateTextTransportForTests((async () => {
          ocrCalls++;
          return { text: 'clean replacement caption', usage: { inputTokens: 1, outputTokens: 1 } };
        }) as never);
        git(root, 'mv', protA, protB);
        commit(root, 'rename protected-OCR image unchanged');
        const protSync = await withEnv({ ...env(), GBRAIN_EMBEDDING_IMAGE_OCR: 'true' }, () =>
          performManagedSync(engine, { sourceId, noPull: true }),
        );
        expect(ocrCalls).toBe(0);
        expect(protSync.status).toBe('synced');
        const protHolds = (await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? [];
        expect(protHolds.some(h => h.path === protB && h.code === 'page_write_failed' && h.meta.write_failure?.origin === 'image_protected_ocr' && h.message.includes('Image OCR contains protected sections'))).toBe(true);
        expect(await engine.getPage(protB, { sourceId, includeDeleted: true })).toBeNull();
        const stillProtA = (await engine.getPage(protA, { sourceId }))!;
        expect(stillProtA.compiled_truth).toContain('<!--- gbrain:facts:begin -->');

        // Replacing held destination pixels when OCR is disabled must hold only the image (image_ocr_required) while unrelated files sync,
        // whereas an active OCR provider outage still blocks the source.
        const afterProtNote = `notes/after-prot-replace-${tag}`;
        writeRepoFile(root, protB, pngWithTag(`prot-replaced-${tag}`));
        writeRepoFile(root, `${afterProtNote}.md`, '---\ntype: note\ntitle: After Protected Replace\n---\n# After Protected Replace\n');
        commit(root, 'replace held protected image pixels + add unrelated note');
        const disabledOcrSync = await withEnv({ ...env(), GBRAIN_EMBEDDING_IMAGE_OCR: 'false' }, () =>
          performManagedSync(engine, { sourceId, noPull: true }),
        );
        expect(disabledOcrSync.status).toBe('synced');
        expect(await engine.getPage(afterProtNote, { sourceId })).not.toBeNull();
        expect(await engine.getPage(protB, { sourceId, includeDeleted: true })).toBeNull();
        const ocrReqHold = ((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? []).find(h => h.path === protB);
        expect(ocrReqHold).toMatchObject({
          path: protB,
          code: 'page_write_failed',
          meta: { write_failure: { origin: 'image_ocr_required' } },
        });

        // Distinct control: OCR enabled but provider throws 503 stays blocking (never silently holds on transient provider outage).
        configureGateway({
          embedding_model: 'openai:text-embedding-3-small',
          embedding_multimodal_model: 'voyage:voyage-multimodal-3',
          embedding_dimensions: 1536,
          env: { OPENAI_API_KEY: 'test-key', VOYAGE_API_KEY: 'test-key', ANTHROPIC_API_KEY: 'test-key' },
        });
        let ocrErrorCalls = 0;
        __setGenerateTextTransportForTests((async () => {
          ocrErrorCalls++;
          throw new Error('OCR provider returned 503');
        }) as never);
        await retryHeld(engine, sourceId);
        const ocrOutageSync = await withEnv({ ...env(), GBRAIN_EMBEDDING_IMAGE_OCR: 'true' }, () =>
          performManagedSync(engine, { sourceId, noPull: true }),
        );
        expect(ocrErrorCalls).toBeGreaterThan(0);
        expect(ocrOutageSync.status).toBe('blocked_by_failures');
        expect(await engine.getPage(protB, { sourceId, includeDeleted: true })).toBeNull();
      }), 240_000);

    test('non-raw_sql upsertImageAssetFile ownership parity and case-only-then-cross-slug rename cleanup', () =>
      withEnv(env(), async () => {
        const tag = randomUUID().slice(0, 8);
        const srcA = await setupClassicSource();
        const srcB = await setupClassicSource();
        const srcArchived = await setupClassicSource();
        const standIn = rustStandIn(engine);

        await engine.putPage(`people/alice-${tag}`, { type: 'person', title: 'Alice', compiled_truth: 'Alice note', timeline: '' }, { sourceId: srcA.sourceId });
        const pageA = (await engine.getPage(`people/alice-${tag}`, { sourceId: srcA.sourceId }))!;
        await engine.putPage(`people/alice-${tag}/photo.png`, { type: 'image', title: 'photo.png', compiled_truth: '', timeline: '' }, { sourceId: srcB.sourceId });
        const pageB = (await engine.getPage(`people/alice-${tag}/photo.png`, { sourceId: srcB.sourceId }))!;
        await engine.putPage(`people/other-${tag}`, { type: 'person', title: 'Other', compiled_truth: 'Other note', timeline: '' }, { sourceId: srcB.sourceId });
        const pageB2 = (await engine.getPage(`people/other-${tag}`, { sourceId: srcB.sourceId }))!;
        await engine.putPage(`people/arch-${tag}`, { type: 'person', title: 'Archived', compiled_truth: 'Archived note', timeline: '' }, { sourceId: srcArchived.sourceId });
        const pageArch = (await engine.getPage(`people/arch-${tag}`, { sourceId: srcArchived.sourceId }))!;

        // 1. Cross-source active owner must never be stolen without raw_sql.
        const activeCrossPath = `people/alice-${tag}/photo.png`;
        await engine.upsertFile({
          source_id: srcA.sourceId,
          page_slug: pageA.slug,
          page_id: pageA.id,
          filename: 'photo.png',
          storage_path: activeCrossPath,
          mime_type: 'image/png',
          size_bytes: 12,
          content_hash: sha('srcA-attachment'),
          metadata: { storage: 'local', bucket: 'test-bucket' },
        });
        const stealActive = await upsertImageAssetFile(standIn, {
          source_id: srcB.sourceId,
          page_slug: pageB.slug,
          page_id: pageB.id,
          filename: 'photo.png',
          storage_path: activeCrossPath,
          mime_type: 'image/png',
          size_bytes: 99,
          content_hash: sha('srcB-steal'),
          metadata: {},
        });
        expect(stealActive).toBeNull();
        const stillSrcA = await engine.getFile(srcA.sourceId, activeCrossPath);
        expect(stillSrcA?.page_id).toBe(pageA.id);
        expect((stillSrcA?.metadata as Record<string, unknown>)?.storage).toBe('local');
        expect((await engine.listFilesForPage(pageA.id)).map(f => f.storage_path)).toContain(activeCrossPath);

        // 2. Cross-source archived owner must never be stolen without raw_sql.
        const archivedCrossPath = `people/arch-${tag}/doc.png`;
        await engine.upsertFile({
          source_id: srcArchived.sourceId,
          page_slug: pageArch.slug,
          page_id: pageArch.id,
          filename: 'doc.png',
          storage_path: archivedCrossPath,
          mime_type: 'image/png',
          size_bytes: 14,
          content_hash: sha('arch-attachment'),
          metadata: { storage: 'local' },
        });
        await engine.executeRaw('UPDATE sources SET archived = true, archived_at = now() WHERE id = $1', [srcArchived.sourceId]);
        const stealArchived = await upsertImageAssetFile(standIn, {
          source_id: srcB.sourceId,
          page_slug: `people/arch-${tag}/doc.png`,
          page_id: pageB.id,
          filename: 'doc.png',
          storage_path: archivedCrossPath,
          mime_type: 'image/png',
          size_bytes: 77,
          content_hash: sha('srcB-steal-arch'),
          metadata: {},
        });
        expect(stealArchived).toBeNull();
        expect((await engine.getFile(srcArchived.sourceId, archivedCrossPath))?.page_id).toBe(pageArch.id);

        // 3. Same-source other-page attachment, storage='local'/'git', and string-scalar JSONB metadata stay untouched.
        const otherPagePath = `people/other-${tag}/pic.png`;
        await engine.upsertFile({
          source_id: srcB.sourceId,
          page_slug: pageB2.slug,
          page_id: pageB2.id,
          filename: 'pic.png',
          storage_path: otherPagePath,
          mime_type: 'image/png',
          size_bytes: 10,
          content_hash: sha('other-page'),
          metadata: {},
        });
        expect(await upsertImageAssetFile(standIn, {
          source_id: srcB.sourceId,
          page_slug: pageB.slug,
          page_id: pageB.id,
          filename: 'pic.png',
          storage_path: otherPagePath,
          mime_type: 'image/png',
          size_bytes: 20,
          content_hash: sha('overwrite-other'),
          metadata: {},
        })).toBeNull();
        expect((await engine.getFile(srcB.sourceId, otherPagePath))?.page_id).toBe(pageB2.id);

        for (const lane of ['local', 'git'] as const) {
          const lanePath = `assets/lane-${lane}-${tag}.png`;
          await engine.upsertFile({
            source_id: srcB.sourceId,
            page_slug: pageB.slug,
            page_id: pageB.id,
            filename: `lane-${lane}.png`,
            storage_path: lanePath,
            mime_type: 'image/png',
            size_bytes: 11,
            content_hash: sha(`lane-${lane}`),
            metadata: { storage: lane },
          });
          expect(await upsertImageAssetFile(standIn, {
            source_id: srcB.sourceId,
            page_slug: pageB.slug,
            page_id: pageB.id,
            filename: `lane-${lane}.png`,
            storage_path: lanePath,
            mime_type: 'image/png',
            size_bytes: 22,
            content_hash: sha(`steal-${lane}`),
            metadata: {},
          })).toBeNull();
          expect(((await engine.getFile(srcB.sourceId, lanePath))?.metadata as Record<string, unknown>)?.storage).toBe(lane);
        }

        const scalarPath = `assets/scalar-${tag}.png`;
        await engine.executeRaw(
          `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
           VALUES ($1, $2, $3, $4, $5, 'image/png', 15, $6, to_jsonb($7::text))`,
          [srcB.sourceId, pageB.slug, pageB.id, 'scalar.png', scalarPath, sha('scalar-orig'), '{"note":"corrupt-scalar"}'],
        );
        const [{ typeof: scalarType }] = await engine.executeRaw<{ typeof: string }>(
          'SELECT jsonb_typeof(metadata) AS typeof FROM files WHERE source_id = $1 AND storage_path = $2',
          [srcB.sourceId, scalarPath],
        );
        expect(scalarType).toBe('string');
        expect(await upsertImageAssetFile(standIn, {
          source_id: srcB.sourceId,
          page_slug: pageB.slug,
          page_id: pageB.id,
          filename: 'scalar.png',
          storage_path: scalarPath,
          mime_type: 'image/png',
          size_bytes: 30,
          content_hash: sha('scalar-overwrite'),
          metadata: {},
        })).toBeNull();
        expect((await engine.getFile(srcB.sourceId, scalarPath))?.content_hash).toBe(sha('scalar-orig'));

        // 4. Unmarked legacy {} rows (both page_id=NULL and same-page page_id) are protected without raw_sql,
        //    while image_import rows (both page_id=NULL and same-page page_id) update cleanly without raw_sql.
        const legacyPath = `Assets/Legacy-${tag}.png`;
        const legacySlug = legacyPath.toLowerCase();
        await engine.putPage(legacySlug, { type: 'image', title: 'legacy', compiled_truth: '', timeline: '' }, { sourceId: srcB.sourceId });
        const legacyPage = (await engine.getPage(legacySlug, { sourceId: srcB.sourceId }))!;
        await engine.upsertFile({
          source_id: srcB.sourceId,
          page_slug: legacySlug,
          page_id: null,
          filename: `Legacy-${tag}.png`,
          storage_path: legacyPath,
          mime_type: 'image/png',
          size_bytes: 12,
          content_hash: sha('legacy-null-v1'),
          metadata: {},
        });
        expect(await upsertImageAssetFile(standIn, {
          source_id: srcB.sourceId,
          page_slug: legacySlug,
          page_id: legacyPage.id,
          filename: `Legacy-${tag}.png`,
          storage_path: legacyPath,
          mime_type: 'image/png',
          size_bytes: 16,
          content_hash: sha('legacy-null-overwrite'),
          metadata: {},
        })).toBeNull();
        expect((await engine.getFile(srcB.sourceId, legacyPath))?.content_hash).toBe(sha('legacy-null-v1'));

        const samePageLegacyPath = `${legacySlug}/extra.png`;
        await engine.upsertFile({
          source_id: srcB.sourceId,
          page_slug: legacySlug,
          page_id: legacyPage.id,
          filename: 'extra.png',
          storage_path: samePageLegacyPath,
          mime_type: 'image/png',
          size_bytes: 14,
          content_hash: sha('same-page-legacy-upload'),
          metadata: {},
        });
        expect(await upsertImageAssetFile(standIn, {
          source_id: srcB.sourceId,
          page_slug: samePageLegacyPath,
          page_id: legacyPage.id,
          filename: 'extra.png',
          storage_path: samePageLegacyPath,
          mime_type: 'image/png',
          size_bytes: 20,
          content_hash: sha('same-page-legacy-overwrite'),
          metadata: {},
        })).toBeNull();
        expect((await engine.getFile(srcB.sourceId, samePageLegacyPath))?.content_hash).toBe(sha('same-page-legacy-upload'));

        const ownImportPath = `Assets/OwnImport-${tag}.png`;
        const ownImportSlug = ownImportPath.toLowerCase();
        await engine.putPage(ownImportSlug, { type: 'image', title: 'own', compiled_truth: '', timeline: '' }, { sourceId: srcB.sourceId });
        const ownImportPage = (await engine.getPage(ownImportSlug, { sourceId: srcB.sourceId }))!;
        await engine.upsertFile({
          source_id: srcB.sourceId,
          page_slug: ownImportSlug,
          page_id: null,
          filename: `OwnImport-${tag}.png`,
          storage_path: ownImportPath,
          mime_type: 'image/png',
          size_bytes: 12,
          content_hash: sha('own-v1'),
          metadata: { storage_origin: 'image_import' },
        });
        const ownHealed = await upsertImageAssetFile(standIn, {
          source_id: srcB.sourceId,
          page_slug: ownImportSlug,
          page_id: ownImportPage.id,
          filename: `OwnImport-${tag}.png`,
          storage_path: ownImportPath,
          mime_type: 'image/png',
          size_bytes: 16,
          content_hash: sha('own-v2'),
          metadata: {},
        });
        expect(ownHealed).not.toBeNull();
        const ownRow = await engine.getFile(srcB.sourceId, ownImportPath);
        expect(ownRow?.page_id).toBe(ownImportPage.id);
        expect(ownRow?.content_hash).toBe(sha('own-v2'));
        expect((ownRow?.metadata as Record<string, unknown>)?.storage_origin).toBe('image_import');

        const ownUpdated = await upsertImageAssetFile(standIn, {
          source_id: srcB.sourceId,
          page_slug: ownImportSlug,
          page_id: ownImportPage.id,
          filename: `OwnImport-${tag}.png`,
          storage_path: ownImportPath,
          mime_type: 'image/png',
          size_bytes: 18,
          content_hash: sha('own-v3'),
          metadata: {},
        });
        expect(ownUpdated?.id).toBe(ownHealed?.id);
        expect((await engine.getFile(srcB.sourceId, ownImportPath))?.content_hash).toBe(sha('own-v3'));

        // 5. Missing listAllSources on a non-raw_sql engine fails closed without calling upsertFile.
        let upsertCalled = false;
        const minimalNoRaw = {
          capabilities: new Set<string>(),
          getFile: async () => null,
          upsertFile: async () => { upsertCalled = true; return { id: 1, created: true }; },
        } as unknown as BrainEngine;
        expect(await upsertImageAssetFile(minimalNoRaw, {
          source_id: srcB.sourceId,
          page_slug: legacySlug,
          page_id: legacyPage.id,
          filename: 'x.png',
          storage_path: `assets/fail-closed-${tag}.png`,
          mime_type: 'image/png',
          size_bytes: 5,
          content_hash: sha('fc'),
          metadata: {},
        })).toBeNull();
        expect(upsertCalled).toBe(false);

        // 6. Case-only rename (unchanged bytes) followed by cross-slug rename cleans up prior-case repo-asset row
        //    while keeping user-uploaded attachments intact.
        const upperPath = `assets/CaseOnly-${tag}.png`;
        const lowerPath = `assets/caseonly-${tag}.png`;
        const movedPath = `archive/caseonly-${tag}.png`;
        const bytes = pngWithTag(`case-rename-${tag}`);
        const { sourceId: ms, root: mroot } = await setupManagedSource({ [upperPath]: bytes });
        expect((await performManagedSync(engine, { sourceId: ms, noPull: true })).added).toBe(1);
        const origImg = (await engine.getPage(lowerPath, { sourceId: ms }))!;
        const attPath = `${lowerPath}/keep-note.pdf`;
        await engine.transaction(tx => withCoordinatedWrite(tx, [ms], async () => {
          await tx.upsertFile({
            source_id: ms,
            page_slug: lowerPath,
            page_id: origImg.id,
            filename: 'keep-note.pdf',
            storage_path: attPath,
            mime_type: 'application/pdf',
            size_bytes: 42,
            content_hash: sha('keep-note'),
            metadata: { storage: 'local', bucket: 'test-bucket' },
          });
        }, TEST_WRITE_ATTRIBUTION));

        git(mroot, 'mv', upperPath, `assets/caseonly-tmp-${tag}.png`);
        git(mroot, 'mv', `assets/caseonly-tmp-${tag}.png`, lowerPath);
        commit(mroot, 'case-only rename');
        expect((await performManagedSync(engine, { sourceId: ms, noPull: true })).status).toBe('synced');

        mkdirSync(join(mroot, 'archive'), { recursive: true });
        git(mroot, 'mv', lowerPath, movedPath);
        commit(mroot, 'cross-slug rename after case-only rename');
        const crossSync = await performManagedSync(engine, { sourceId: ms, noPull: true });
        expect(crossSync.status).toBe('synced');
        expect(await engine.getFile(ms, upperPath)).toBeNull();
        expect(await engine.getFile(ms, lowerPath)).toBeNull();
        expect((await engine.getFile(ms, movedPath))?.page_id).toBe(origImg.id);
        expect((await engine.getFile(ms, attPath))?.page_id).toBe(origImg.id);
      }), 240_000);

    test('renaming or re-importing a restricted image preserves visibility, readable_by, page_readers, and hides retained attachments/raw_data from unauthorized remote callers', () =>
      withEnv(env(), async () => {
        const tag = randomUUID().slice(0, 8);
        const privOld = `private/img-priv-old-${tag}.png`;
        const privNew = `private/img-priv-new-${tag}.png`;
        const readersOld = `restricted/img-readers-old-${tag}.png`;
        const readersNew = `restricted/img-readers-new-${tag}.png`;
        const closedOld = `closed/img-closed-old-${tag}.png`;
        const closedNew = `closed/img-closed-new-${tag}.png`;
        const reimportRel = `private/img-reimport-${tag}.png`;

        const { sourceId, root } = await setupManagedSource({
          [privOld]: pngWithTag(`priv-${tag}`),
          [readersOld]: pngWithTag(`readers-${tag}`),
          [closedOld]: pngWithTag(`closed-${tag}`),
        });
        expect((await performManagedSync(engine, { sourceId, noPull: true })).added).toBe(3);

        // Label the three synced images with database-stored access controls:
        // 1. visibility: private + access: restricted + readable_by: ['alice-example']
        // 2. readable_by: ['alice-example'] alone (no visibility: private)
        // 3. malformed readable_by: null (fail-closed nobody — key presence still restricts)
        await engine.transaction(tx => withCoordinatedWrite(tx, [sourceId], async () => {
          await executeRawJsonb(
            tx,
            'UPDATE pages SET frontmatter = frontmatter || $3::jsonb WHERE source_id = $1 AND slug = $2',
            [sourceId, privOld],
            [{ visibility: 'private', access: 'restricted', readable_by: ['alice-example'], derived_from: ['finance/secret'] }],
          );
          await executeRawJsonb(
            tx,
            'UPDATE pages SET frontmatter = frontmatter || $3::jsonb WHERE source_id = $1 AND slug = $2',
            [sourceId, readersOld],
            [{ readable_by: ['alice-example'] }],
          );
          await executeRawJsonb(
            tx,
            'UPDATE pages SET frontmatter = frontmatter || $3::jsonb WHERE source_id = $1 AND slug = $2',
            [sourceId, closedOld],
            [{ readable_by: null }],
          );
        }, TEST_WRITE_ATTRIBUTION));

        // Attach a user-uploaded file and raw_data to each restricted image before rename.
        const uploadDir = join(home, `restricted-${tag}`);
        mkdirSync(uploadDir, { recursive: true });
        const privAtt = join(uploadDir, 'priv-secret.pdf');
        const readersAtt = join(uploadDir, 'readers-secret.pdf');
        const closedAtt = join(uploadDir, 'closed-secret.pdf');
        writeFileSync(privAtt, Buffer.from(`priv-att-${tag}`));
        writeFileSync(readersAtt, Buffer.from(`readers-att-${tag}`));
        writeFileSync(closedAtt, Buffer.from(`closed-att-${tag}`));
        await callOp('file_upload', sourceId, { path: privAtt, page_slug: privOld });
        await callOp('file_upload', sourceId, { path: readersAtt, page_slug: readersOld });
        await callOp('file_upload', sourceId, { path: closedAtt, page_slug: closedOld });
        await callOp('put_raw_data', sourceId, { slug: privOld, source: 'notes', data: { secret: 'priv-raw' } });
        await callOp('put_raw_data', sourceId, { slug: readersOld, source: 'notes', data: { secret: 'readers-raw' } });
        await callOp('put_raw_data', sourceId, { slug: closedOld, source: 'notes', data: { secret: 'closed-raw' } });

        // Align sync-import-provenance with the labelled pages' revisions so managed sync pairs each git mv as an in-place rename.
        for (const slug of [privOld, readersOld, closedOld]) {
          const snap = (await engine.readPageSnapshot(slug, { sourceId, includeDeleted: true }))!;
          await engine.executeRaw(
            "UPDATE op_checkpoints SET completed_keys = jsonb_set(completed_keys, '{0,revision}', to_jsonb($2::text)) WHERE op = 'sync-import-provenance' AND (completed_keys->0->>'page_id')::bigint = $1",
            [snap.page.id, snap.revision],
          );
        }

        // Rename all three images in Git and sync.
        git(root, 'mv', privOld, privNew);
        git(root, 'mv', readersOld, readersNew);
        git(root, 'mv', closedOld, closedNew);
        commit(root, 'rename restricted images');
        const renamed = await performManagedSync(engine, { sourceId, noPull: true });
        expect(renamed.status).toBe('synced');
        expect(renamed.renamed).toBe(3);

        // Verify stored frontmatter AND page_readers trigger survived the in-place move + applyImportTransaction.
        const [privRow] = await engine.executeRaw<{ frontmatter: Record<string, unknown>; page_readers: string[] | null }>(
          'SELECT frontmatter, page_readers FROM pages WHERE source_id = $1 AND slug = $2',
          [sourceId, privNew],
        );
        expect(privRow?.frontmatter?.visibility).toBe('private');
        expect(privRow?.frontmatter?.access).toBe('restricted');
        expect(privRow?.frontmatter?.readable_by).toEqual(['alice-example']);
        expect(privRow?.frontmatter?.derived_from).toEqual(['finance/secret']);
        expect(privRow?.page_readers).toEqual(['member:alice-example']);

        const [readersRow] = await engine.executeRaw<{ frontmatter: Record<string, unknown>; page_readers: string[] | null }>(
          'SELECT frontmatter, page_readers FROM pages WHERE source_id = $1 AND slug = $2',
          [sourceId, readersNew],
        );
        expect(readersRow?.frontmatter?.readable_by).toEqual(['alice-example']);
        expect(readersRow?.page_readers).toEqual(['member:alice-example']);

        const [closedRow] = await engine.executeRaw<{ has_key: boolean; page_readers: string[] | null }>(
          "SELECT (frontmatter ? 'readable_by') AS has_key, page_readers FROM pages WHERE source_id = $1 AND slug = $2",
          [sourceId, closedNew],
        );
        expect(closedRow?.has_key).toBe(true);
        expect(closedRow?.page_readers).toEqual(['!nobody']);

        // Unauthorized remote caller (no member identity) must NOT see retained raw_data or attachments on any moved image.
        for (const [slug, attPath] of [
          [privNew, `${privOld}/priv-secret.pdf`],
          [readersNew, `${readersOld}/readers-secret.pdf`],
          [closedNew, `${closedOld}/closed-secret.pdf`],
        ] as const) {
          expect(await callOp('get_raw_data', sourceId, { slug }, true)).toEqual([]);
          expect(await callOp('file_list', sourceId, { slug }, true)).toEqual([]);
          await expect(callOp('file_url', sourceId, { storage_path: attPath }, true)).rejects.toThrow(/File not found/);
        }

        // Wrong member identity (bob-example) is also blocked on readersNew; authorized reader (alice-example) can read it.
        const bobAccess = { identity: ['member:bob-example'], restricted: true, hidePrivate: true, privateReadableSources: [] as string[], satisfiedRuleIds: [] as string[], owner: false, ownerReadsRestricted: false, lineage: false };
        const aliceAccess = { identity: ['member:alice-example'], restricted: true, hidePrivate: true, privateReadableSources: [] as string[], satisfiedRuleIds: [] as string[], owner: false, ownerReadsRestricted: false, lineage: false };
        expect(await withCallerAccess(bobAccess, () => callOp('get_raw_data', sourceId, { slug: readersNew }, true))).toEqual([]);
        expect(await withCallerAccess(bobAccess, () => callOp('file_list', sourceId, { slug: readersNew }, true))).toEqual([]);
        await expect(withCallerAccess(bobAccess, () => callOp('file_url', sourceId, { storage_path: `${readersOld}/readers-secret.pdf` }, true))).rejects.toThrow(/File not found/);

        const aliceRaw = await withCallerAccess(aliceAccess, () => callOp('get_raw_data', sourceId, { slug: readersNew }, true));
        expect(aliceRaw).toHaveLength(1);
        expect((aliceRaw[0] as Record<string, any>).data).toEqual({ secret: 'readers-raw' });
        const aliceFiles = await withCallerAccess(aliceAccess, () => callOp('file_list', sourceId, { slug: readersNew }, true));
        expect((aliceFiles as unknown as Array<{ filename: string }>).map(f => f.filename)).toContain('readers-secret.pdf');
        const aliceUrl = await withCallerAccess(aliceAccess, () => callOp('file_url', sourceId, { storage_path: `${readersOld}/readers-secret.pdf` }, true));
        expect(aliceUrl.storage_path).toBe(`${readersOld}/readers-secret.pdf`);

        // Trusted local CLI caller still sees all retained data on privNew.
        expect((await callOp('get_raw_data', sourceId, { slug: privNew }, false))).toHaveLength(1);
        expect(((await callOp('file_list', sourceId, { slug: privNew }, false)) as unknown as Array<{ filename: string }>).map(f => f.filename)).toContain('priv-secret.pdf');

        // Direct same-slug importImageFile re-import with updated bytes also preserves DB-stored access labels.
        const classic = await setupClassicSource();
        const reimportFile = join(classic.root, reimportRel);
        writeRepoFile(classic.root, reimportRel, pngWithTag(`reimport-v1-${tag}`));
        expect((await importImageFile(engine, reimportFile, reimportRel, { sourceId: classic.sourceId, noEmbed: true })).status).toBe('imported');
        await executeRawJsonb(
          engine,
          'UPDATE pages SET frontmatter = frontmatter || $3::jsonb WHERE source_id = $1 AND slug = $2',
          [classic.sourceId, reimportRel],
          [{ visibility: 'private', confidentiality: 'secret', readable_by: ['alice-example'], pinned_question: true }],
        );
        writeRepoFile(classic.root, reimportRel, pngWithTag(`reimport-v2-${tag}`));
        expect((await importImageFile(engine, reimportFile, reimportRel, { sourceId: classic.sourceId, noEmbed: true })).status).toBe('imported');
        const [reRow] = await engine.executeRaw<{ frontmatter: Record<string, unknown>; page_readers: string[] | null }>(
          'SELECT frontmatter, page_readers FROM pages WHERE source_id = $1 AND slug = $2',
          [classic.sourceId, reimportRel],
        );
        expect(reRow?.frontmatter?.visibility).toBe('private');
        expect(reRow?.frontmatter?.confidentiality).toBe('secret');
        expect(reRow?.frontmatter?.readable_by).toEqual(['alice-example']);
        expect(reRow?.frontmatter?.pinned_question).toBe(true);
        expect(reRow?.page_readers).toEqual(['member:alice-example']);

        // Slug-only (page_id=NULL) same-source attachment uploaded before a restricted image existed
        // must move & bind to the renamed image and remain hidden from unauthorized remote callers.
        const slugOnlyOld = `notes/slug-only-old-${tag}.png`;
        const slugOnlyNew = `notes/slug-only-new-${tag}.png`;
        const { sourceId: soSrc, root: soRoot } = await setupManagedSource({
          'README.md': '# Slug Only\n',
        });
        expect((await performManagedSync(engine, { sourceId: soSrc, noPull: true })).status).toBe('first_sync');
        const prePdf = join(home, `pre-slug-only-${tag}.pdf`);
        writeFileSync(prePdf, Buffer.from(`pre-existing-secret-${tag}`));
        const preUp = await callOp('file_upload', soSrc, { path: prePdf, page_slug: slugOnlyOld });
        const prePath = String(preUp.storage_path);
        const [preRow] = await engine.executeRaw<{ page_id: number | null; page_slug: string | null }>(
          'SELECT page_id, page_slug FROM files WHERE storage_path = $1',
          [prePath],
        );
        expect(preRow?.page_id).toBeNull();
        expect(preRow?.page_slug).toBe(slugOnlyOld);

        writeRepoFile(soRoot, slugOnlyOld, pngWithTag(`slug-only-img-${tag}`));
        commit(soRoot, 'add restricted image after pre-upload');
        expect((await performManagedSync(engine, { sourceId: soSrc, noPull: true })).status).toBe('synced');
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await executeRawJsonb(
          engine,
          'UPDATE pages SET frontmatter = frontmatter || $3::jsonb WHERE source_id = $1 AND slug = $2',
          [soSrc, slugOnlyOld],
          [{ readable_by: ['alice-example'] }],
        );
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        const soSnap = (await engine.readPageSnapshot(slugOnlyOld, { sourceId: soSrc, includeDeleted: true }))!;
        await engine.executeRaw(
          "UPDATE op_checkpoints SET completed_keys = jsonb_set(completed_keys, '{0,revision}', to_jsonb($2::text)) WHERE op = 'sync-import-provenance' AND (completed_keys->0->>'page_id')::bigint = $1",
          [soSnap.page.id, soSnap.revision],
        );
        expect(await callOp('file_list', soSrc, { slug: slugOnlyOld }, true)).toEqual([]);
        await expect(callOp('file_url', soSrc, { storage_path: prePath }, true)).rejects.toThrow(/File not found/);

        git(soRoot, 'mv', slugOnlyOld, slugOnlyNew);
        commit(soRoot, 'rename restricted image with slug-only attachment');
        const soRenamed = await performManagedSync(engine, { sourceId: soSrc, noPull: true });
        expect(soRenamed.status).toBe('synced');
        expect(soRenamed.renamed).toBe(1);
        const movedSoPage = (await engine.getPage(slugOnlyNew, { sourceId: soSrc }))!;
        const [reboundRow] = await engine.executeRaw<{ page_id: number | null; page_slug: string | null }>(
          'SELECT page_id, page_slug FROM files WHERE storage_path = $1',
          [prePath],
        );
        expect(Number(reboundRow?.page_id)).toBe(Number(movedSoPage.id));
        expect(reboundRow?.page_slug).toBe(slugOnlyNew);
        expect(await callOp('file_list', soSrc, { slug: slugOnlyOld }, true)).toEqual([]);
        expect(await callOp('file_list', soSrc, { slug: slugOnlyNew }, true)).toEqual([]);
        await expect(callOp('file_url', soSrc, { storage_path: prePath }, true)).rejects.toThrow(/File not found/);
        expect((await withCallerAccess(aliceAccess, () => callOp('file_url', soSrc, { storage_path: prePath }, true))).storage_path).toBe(prePath);

        // Foreign-source slug-only (page_id=NULL) attachment relying on a restricted image's slug
        // must hold/refuse the in-place move so the foreign attachment never becomes readable.
        const foreignOld = `notes/foreign-so-old-${tag}.png`;
        const foreignNew = `notes/foreign-so-new-${tag}.png`;
        const { sourceId: foreignAttSrc } = await setupManagedSource({ 'README.md': '# Other\n' });
        const { sourceId: foreignImgSrc, root: foreignImgRoot } = await setupManagedSource({
          [foreignOld]: pngWithTag(`foreign-so-img-${tag}`),
        });
        expect((await performManagedSync(engine, { sourceId: foreignAttSrc, noPull: true })).status).toBe('first_sync');
        expect((await performManagedSync(engine, { sourceId: foreignImgSrc, noPull: true })).status).toBe('first_sync');
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await executeRawJsonb(
          engine,
          'UPDATE pages SET frontmatter = frontmatter || $3::jsonb WHERE source_id = $1 AND slug = $2',
          [foreignImgSrc, foreignOld],
          [{ visibility: 'private' }],
        );
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        const foreignSnap = (await engine.readPageSnapshot(foreignOld, { sourceId: foreignImgSrc, includeDeleted: true }))!;
        await engine.executeRaw(
          "UPDATE op_checkpoints SET completed_keys = jsonb_set(completed_keys, '{0,revision}', to_jsonb($2::text)) WHERE op = 'sync-import-provenance' AND (completed_keys->0->>'page_id')::bigint = $1",
          [foreignSnap.page.id, foreignSnap.revision],
        );
        const foreignPdf = join(home, `foreign-so-${tag}.pdf`);
        writeFileSync(foreignPdf, Buffer.from(`foreign-secret-${tag}`));
        const foreignUp = await callOp('file_upload', foreignAttSrc, { path: foreignPdf, page_slug: foreignOld });
        const foreignAttPath = String(foreignUp.storage_path);
        expect(await callOp('file_list', foreignAttSrc, { slug: foreignOld }, true)).toEqual([]);
        await expect(callOp('file_url', foreignAttSrc, { storage_path: foreignAttPath }, true)).rejects.toThrow(/File not found/);
        git(foreignImgRoot, 'mv', foreignOld, foreignNew);
        commit(foreignImgRoot, 'rename restricted image with foreign slug-only attachment');
        const foreignSync = await performManagedSync(engine, { sourceId: foreignImgSrc, noPull: true });
        expect(foreignSync.status).toBe('synced');
        expect((await readGitSourceHolds(engine, { sourceIds: [foreignImgSrc] }))[0]?.holds[0]).toMatchObject({
          path: foreignNew,
          code: 'page_write_failed',
          meta: { write_failure: { origin: 'image_rename_foreign_attachment' } },
        });
        expect(await engine.getPage(foreignOld, { sourceId: foreignImgSrc })).not.toBeNull();
        expect(await callOp('file_list', foreignAttSrc, { slug: foreignOld }, true)).toEqual([]);
        await expect(callOp('file_url', foreignAttSrc, { storage_path: foreignAttPath }, true)).rejects.toThrow(/File not found/);

        // Disjoint multi-source reader sets: source A allows Alice, source B allows Bob, source C holds an unbound
        // page_id=NULL upload at that slug. Removing A would let Bob pass B alone and read C's attachment, so refuse.
        const multiOld = `notes/multi-reader-${tag}.png`;
        const multiNew = `notes/multi-reader-new-${tag}.png`;
        const { sourceId: multiSrcA, root: multiRootA } = await setupManagedSource({
          [multiOld]: pngWithTag(`multi-a-${tag}`),
        });
        const { sourceId: multiSrcB } = await setupManagedSource({
          [multiOld]: pngWithTag(`multi-b-${tag}`),
        });
        const { sourceId: multiSrcC } = await setupManagedSource({ 'README.md': '# Source C\n' });
        expect((await performManagedSync(engine, { sourceId: multiSrcA, noPull: true })).status).toBe('first_sync');
        expect((await performManagedSync(engine, { sourceId: multiSrcB, noPull: true })).status).toBe('first_sync');
        expect((await performManagedSync(engine, { sourceId: multiSrcC, noPull: true })).status).toBe('first_sync');
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await executeRawJsonb(
          engine,
          'UPDATE pages SET frontmatter = frontmatter || $3::jsonb WHERE source_id = $1 AND slug = $2',
          [multiSrcA, multiOld],
          [{ readable_by: ['alice-example'] }],
        );
        await executeRawJsonb(
          engine,
          'UPDATE pages SET frontmatter = frontmatter || $3::jsonb WHERE source_id = $1 AND slug = $2',
          [multiSrcB, multiOld],
          [{ readable_by: ['bob-example'] }],
        );
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        const multiSnapA = (await engine.readPageSnapshot(multiOld, { sourceId: multiSrcA, includeDeleted: true }))!;
        await engine.executeRaw(
          "UPDATE op_checkpoints SET completed_keys = jsonb_set(completed_keys, '{0,revision}', to_jsonb($2::text)) WHERE op = 'sync-import-provenance' AND (completed_keys->0->>'page_id')::bigint = $1",
          [multiSnapA.page.id, multiSnapA.revision],
        );
        const multiPdf = join(home, `multi-c-${tag}.pdf`);
        writeFileSync(multiPdf, Buffer.from(`multi-c-secret-${tag}`));
        const multiUp = await callOp('file_upload', multiSrcC, { path: multiPdf, page_slug: multiOld });
        const multiAttPath = String(multiUp.storage_path);
        expect(await withCallerAccess(bobAccess, () => callOp('file_list', multiSrcC, { slug: multiOld }, true))).toEqual([]);
        await expect(withCallerAccess(bobAccess, () => callOp('file_url', multiSrcC, { storage_path: multiAttPath }, true))).rejects.toThrow(/File not found/);
        git(multiRootA, 'mv', multiOld, multiNew);
        commit(multiRootA, 'rename source A image off shared slug');
        const multiSync = await performManagedSync(engine, { sourceId: multiSrcA, noPull: true });
        expect(multiSync.status).toBe('synced');
        expect((await readGitSourceHolds(engine, { sourceIds: [multiSrcA] }))[0]?.holds[0]).toMatchObject({
          path: multiNew,
          code: 'page_write_failed',
          meta: { write_failure: { origin: 'image_rename_foreign_attachment' } },
        });
        expect(await engine.getPage(multiOld, { sourceId: multiSrcA })).not.toBeNull();
        expect(await withCallerAccess(bobAccess, () => callOp('file_list', multiSrcC, { slug: multiOld }, true))).toEqual([]);
        await expect(withCallerAccess(bobAccess, () => callOp('file_url', multiSrcC, { storage_path: multiAttPath }, true))).rejects.toThrow(/File not found/);

      }), 240_000);

    test('renaming an image out of a folder access rule or pending coverage is refused so retained attachments and raw_data stay protected', () =>
      withEnv(env(), async () => {
        const tag = randomUUID().slice(0, 6);
        const bobAccess = { identity: ['member:bob-example'], restricted: true, hidePrivate: true, privateReadableSources: [] as string[], satisfiedRuleIds: [] as string[] };
        const aliceAccess = { identity: ['member:alice-example'], restricted: true, hidePrivate: true, privateReadableSources: [] as string[], satisfiedRuleIds: [] as string[] };
        // Moving an image out of a folder access rule or pending coverage would drop folder_rule_ids via the v283 trigger
        // and widen access to retained DB attachments and raw_data; moving within the same rule succeeds, moving out is refused.
        const folderRel = `restricted/folder-img-${tag}.png`;
        const folderSubRel = `restricted/sub/folder-img-${tag}.png`;
        const publicRel = `public/folder-img-${tag}.png`;
        const { sourceId: folderSrc, root: folderRoot } = await setupManagedSource({
          [folderRel]: pngWithTag(`folder-rule-img-${tag}`),
        });
        await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING', [folderSrc]);
        await engine.executeRaw(
          "INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, 'restricted-only', 'restricted/', ARRAY['member:alice-example']::text[], 1)",
          [folderSrc],
        );
        expect((await performManagedSync(engine, { sourceId: folderSrc, noPull: true })).status).toBe('first_sync');
        const folderPage = (await engine.getPage(folderRel, { sourceId: folderSrc }))!;
        const [stampedFolder] = await engine.executeRaw<{ folder_rule_ids: string[] | null }>(
          'SELECT folder_rule_ids FROM pages WHERE id = $1',
          [folderPage.id],
        );
        expect(stampedFolder?.folder_rule_ids).toEqual([`${folderSrc}:restricted-only`]);
        const folderPdf = join(home, `folder-secret-${tag}.pdf`);
        writeFileSync(folderPdf, Buffer.from(`folder-secret-pdf-${tag}`));
        const folderUp = await callOp('file_upload', folderSrc, { path: folderPdf, page_slug: folderRel });
        const folderAttPath = String(folderUp.storage_path);
        await engine.putRawData(folderRel, 'image-meta', { secret: `folder-raw-${tag}` }, { sourceId: folderSrc });
        const aliceFolderAccess = {
          ...aliceAccess,
          restricted: true,
          satisfiedRuleIds: [`${folderSrc}:restricted-only`],
        };
        expect(await withCallerAccess(bobAccess, () => callOp('file_list', folderSrc, { slug: folderRel }, true))).toEqual([]);
        await expect(withCallerAccess(bobAccess, () => callOp('file_url', folderSrc, { storage_path: folderAttPath }, true))).rejects.toThrow(/File not found/);
        expect(await withCallerAccess(bobAccess, () => callOp('get_raw_data', folderSrc, { slug: folderRel }, true))).toEqual([]);
        expect((await withCallerAccess(aliceFolderAccess, () => callOp('file_url', folderSrc, { storage_path: folderAttPath }, true))).storage_path).toBe(folderAttPath);
        expect(await withCallerAccess(aliceFolderAccess, () => callOp('get_raw_data', folderSrc, { slug: folderRel }, true))).toHaveLength(1);

        // Moving within the same restricted/ folder keeps the rule and succeeds.
        mkdirSync(join(folderRoot, 'restricted', 'sub'), { recursive: true });
        git(folderRoot, 'mv', folderRel, folderSubRel);
        commit(folderRoot, 'rename image within restricted folder');
        const withinSync = await performManagedSync(engine, { sourceId: folderSrc, noPull: true });
        expect(withinSync.status).toBe('synced');
        expect(withinSync.renamed).toBe(1);
        expect(await withCallerAccess(bobAccess, () => callOp('file_list', folderSrc, { slug: folderSubRel }, true))).toEqual([]);
        expect(await withCallerAccess(bobAccess, () => callOp('get_raw_data', folderSrc, { slug: folderSubRel }, true))).toEqual([]);
        expect((await withCallerAccess(aliceFolderAccess, () => callOp('file_url', folderSrc, { storage_path: folderAttPath }, true))).storage_path).toBe(folderAttPath);
        expect(await withCallerAccess(aliceFolderAccess, () => callOp('get_raw_data', folderSrc, { slug: folderSubRel }, true))).toHaveLength(1);

        // Moving out of restricted/ into public/ must be refused so retained attachments and raw_data are never exposed.
        mkdirSync(join(folderRoot, 'public'), { recursive: true });
        git(folderRoot, 'mv', folderSubRel, publicRel);
        commit(folderRoot, 'attempt moving restricted image to public');
        const outSync = await performManagedSync(engine, { sourceId: folderSrc, noPull: true });
        expect(outSync.status).toBe('synced');
        expect((await readGitSourceHolds(engine, { sourceIds: [folderSrc] }))[0]?.holds[0]).toMatchObject({
          path: publicRel,
          code: 'page_write_failed',
          meta: { write_failure: { origin: 'image_rename_folder_access' } },
        });
        expect(await engine.getPage(folderSubRel, { sourceId: folderSrc })).not.toBeNull();
        expect(await engine.getPage(publicRel, { sourceId: folderSrc })).toBeNull();
        expect(await withCallerAccess(bobAccess, () => callOp('file_list', folderSrc, { slug: folderSubRel }, true))).toEqual([]);
        expect(await withCallerAccess(bobAccess, () => callOp('file_list', folderSrc, { slug: publicRel }, true))).toEqual([]);
        await expect(withCallerAccess(bobAccess, () => callOp('file_url', folderSrc, { storage_path: folderAttPath }, true))).rejects.toThrow(/File not found/);
        expect(await withCallerAccess(bobAccess, () => callOp('get_raw_data', folderSrc, { slug: folderSubRel }, true))).toEqual([]);
        expect(await withCallerAccess(bobAccess, () => callOp('get_raw_data', folderSrc, { slug: publicRel }, true))).toEqual([]);

        // Pending coverage refusal: moving an image out of a prefix under access_pending_coverage is also refused.
        const pendRel = `pending/cov-img-${tag}.png`;
        const pendOutRel = `public/cov-img-${tag}.png`;
        const { sourceId: pendSrc, root: pendRoot } = await setupManagedSource({
          [pendRel]: pngWithTag(`pending-cov-img-${tag}`),
        });
        await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING', [pendSrc]);
        await engine.executeRaw(
          "INSERT INTO access_pending_coverage (source_id, prefix, reason, revision) VALUES ($1, 'pending/', 'pending', 1)",
          [pendSrc],
        );
        expect((await performManagedSync(engine, { sourceId: pendSrc, noPull: true })).status).toBe('first_sync');
        mkdirSync(join(pendRoot, 'public'), { recursive: true });
        git(pendRoot, 'mv', pendRel, pendOutRel);
        commit(pendRoot, 'attempt moving pending-covered image to public');
        const pendSync = await performManagedSync(engine, { sourceId: pendSrc, noPull: true });
        expect(pendSync.status).toBe('synced');
        expect((await readGitSourceHolds(engine, { sourceIds: [pendSrc] }))[0]?.holds[0]).toMatchObject({
          path: pendOutRel,
          code: 'page_write_failed',
          meta: { write_failure: { origin: 'image_rename_folder_access' } },
        });
        expect(await engine.getPage(pendRel, { sourceId: pendSrc })).not.toBeNull();
        expect(await engine.getPage(pendOutRel, { sourceId: pendSrc })).toBeNull();
      }), 240_000);

    test('cross-source page-bound attachments stay protected across forward and reverse image renames', () =>
      withEnv(env(), async () => {
        const tag = randomUUID().slice(0, 6);
        const bobAccess = { identity: ['member:bob-example'], restricted: true, hidePrivate: true, privateReadableSources: [] as string[], satisfiedRuleIds: [] as string[], owner: false, ownerReadsRestricted: false, lineage: false };

        // 1. Cross-source page-bound attachment protection (BOTH forward move of A and reverse move of B).
        const crossSlug = `notes/bound-cross-${tag}.png`;
        const crossMovedA = `notes/bound-cross-a-${tag}.png`;
        const crossMovedB = `notes/bound-cross-b-${tag}.png`;
        const { sourceId: srcA, root: rootA } = await setupManagedSource({
          [crossSlug]: pngWithTag(`bound-cross-a-${tag}`),
        });
        const { sourceId: srcB, root: rootB } = await setupManagedSource({
          [crossSlug]: pngWithTag(`bound-cross-b-${tag}`),
        });
        expect((await performManagedSync(engine, { sourceId: srcA, noPull: true })).status).toBe('first_sync');
        expect((await performManagedSync(engine, { sourceId: srcB, noPull: true })).status).toBe('first_sync');
        const pageB = (await engine.getPage(crossSlug, { sourceId: srcB }))!;
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await executeRawJsonb(
          engine,
          'UPDATE pages SET frontmatter = frontmatter || $3::jsonb WHERE source_id = $1 AND slug = $2',
          [srcA, crossSlug],
          [{ readable_by: ['alice-example'] }],
        );
        await executeRawJsonb(
          engine,
          'UPDATE pages SET frontmatter = frontmatter || $3::jsonb WHERE source_id = $1 AND slug = $2',
          [srcB, crossSlug],
          [{ readable_by: ['bob-example'] }],
        );
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        for (const [sid] of [[srcA], [srcB]] as const) {
          const snap = (await engine.readPageSnapshot(crossSlug, { sourceId: sid, includeDeleted: true }))!;
          await engine.executeRaw(
            "UPDATE op_checkpoints SET completed_keys = jsonb_set(completed_keys, '{0,revision}', to_jsonb($2::text)) WHERE op = 'sync-import-provenance' AND (completed_keys->0->>'page_id')::bigint = $1",
            [snap.page.id, snap.revision],
          );
        }
        const boundPdf = join(home, `bound-b-${tag}.pdf`);
        writeFileSync(boundPdf, Buffer.from(`bound-b-secret-${tag}`));
        const boundUp = await callOp('file_upload', srcB, { path: boundPdf, page_slug: crossSlug });
        const boundPath = String(boundUp.storage_path);
        const [boundRow] = await engine.executeRaw<{ page_id: number | null }>('SELECT page_id FROM files WHERE storage_path = $1', [boundPath]);
        expect(Number(boundRow?.page_id)).toBe(Number(pageB.id));
        // Before any rename, Bob cannot see B's bound upload because A restricts the shared slug.
        expect(await withCallerAccess(bobAccess, () => callOp('file_list', srcB, { slug: crossSlug }, true))).toEqual([]);
        await expect(withCallerAccess(bobAccess, () => callOp('file_url', srcB, { storage_path: boundPath }, true))).rejects.toThrow(/File not found/);

        // Forward move (A moves off shared slug): must be refused so B's bound upload stays protected by A.
        git(rootA, 'mv', crossSlug, crossMovedA);
        commit(rootA, 'attempt moving source A image off shared slug');
        const syncForward = await performManagedSync(engine, { sourceId: srcA, noPull: true });
        expect(syncForward.status).toBe('synced');
        expect((await readGitSourceHolds(engine, { sourceIds: [srcA] }))[0]?.holds[0]).toMatchObject({
          path: crossMovedA,
          code: 'page_write_failed',
          meta: { write_failure: { origin: 'image_rename_foreign_attachment' } },
        });
        expect(await engine.getPage(crossSlug, { sourceId: srcA })).not.toBeNull();
        expect(await withCallerAccess(bobAccess, () => callOp('file_list', srcB, { slug: crossSlug }, true))).toEqual([]);
        await expect(withCallerAccess(bobAccess, () => callOp('file_url', srcB, { storage_path: boundPath }, true))).rejects.toThrow(/File not found/);

        // Reverse move (B moves off shared slug carrying its bound upload away from A's restriction): must also be refused.
        git(rootB, 'mv', crossSlug, crossMovedB);
        commit(rootB, 'attempt moving source B image and bound attachment off shared slug');
        const syncReverse = await performManagedSync(engine, { sourceId: srcB, noPull: true });
        expect(syncReverse.status).toBe('synced');
        expect((await readGitSourceHolds(engine, { sourceIds: [srcB] }))[0]?.holds[0]).toMatchObject({
          path: crossMovedB,
          code: 'page_write_failed',
          meta: { write_failure: { origin: 'image_rename_foreign_attachment' } },
        });
        expect(await engine.getPage(crossSlug, { sourceId: srcB })).not.toBeNull();
        expect(await withCallerAccess(bobAccess, () => callOp('file_list', srcB, { slug: crossSlug }, true))).toEqual([]);
        await expect(withCallerAccess(bobAccess, () => callOp('file_url', srcB, { storage_path: boundPath }, true))).rejects.toThrow(/File not found/);

        // Reverse move with a legacy unmarked ({}) upload occupying B's OWN path (and NO file row on A):
        // SQL 3-valued NULL in NOT (... AND f.metadata->>'storage_origin' = 'image_import') must not drop the row.
        const legSlug = `notes/legacy-rev-${tag}.png`;
        const legMoved = `notes/legacy-rev-moved-${tag}.png`;
        const { sourceId: legSrcA } = await setupManagedSource({
          [`${legSlug}.md`]: '---\ntype: note\ntitle: Restricting A\nreadable_by: [alice-example]\n---\n# A\n',
        });
        const { sourceId: legSrcB, root: legRootB } = await setupManagedSource({
          [legSlug]: pngWithTag(`legacy-rev-b-${tag}`),
        });
        expect((await performManagedSync(engine, { sourceId: legSrcA, noPull: true })).status).toBe('first_sync');
        expect((await performManagedSync(engine, { sourceId: legSrcB, noPull: true })).status).toBe('first_sync');
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await executeRawJsonb(
          engine,
          'UPDATE pages SET frontmatter = frontmatter || $3::jsonb WHERE source_id = $1 AND slug = $2',
          [legSrcB, legSlug],
          [{ readable_by: ['bob-example'] }],
        );
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        const legSnapB = (await engine.readPageSnapshot(legSlug, { sourceId: legSrcB, includeDeleted: true }))!;
        await engine.executeRaw(
          "UPDATE op_checkpoints SET completed_keys = jsonb_set(completed_keys, '{0,revision}', to_jsonb($2::text)) WHERE op = 'sync-import-provenance' AND (completed_keys->0->>'page_id')::bigint = $1",
          [legSnapB.page.id, legSnapB.revision],
        );
        // Simulate a legacy unmarked {} upload occupying B's own path (and put matching bytes in local storage).
        const legUploadBytes = pngWithTag(`legacy-rev-upload-${tag}`);
        mkdirSync(join(storageDir, legSlug, '..'), { recursive: true });
        writeFileSync(join(storageDir, legSlug), legUploadBytes);
        await executeRawJsonb(
          engine,
          'UPDATE files SET content_hash = $3, size_bytes = $4, metadata = $5::jsonb WHERE source_id = $1 AND storage_path = $2',
          [legSrcB, legSlug, sha(legUploadBytes), legUploadBytes.length],
          [{}],
        );
        // Before rename, Bob cannot see B's legacy upload because legSrcA's restricted note shares legSlug.
        expect(await withCallerAccess(bobAccess, () => callOp('file_list', legSrcB, { slug: legSlug }, true))).toEqual([]);
        await expect(withCallerAccess(bobAccess, () => callOp('file_url', legSrcB, { storage_path: legSlug }, true))).rejects.toThrow(/File not found/);
        // Attempt moving B off legSlug: must be refused so the retained legacy {} upload stays protected by legSrcA.
        git(legRootB, 'mv', legSlug, legMoved);
        commit(legRootB, 'attempt moving source B with legacy {} upload at own path off shared slug');
        const legSync = await performManagedSync(engine, { sourceId: legSrcB, noPull: true });
        expect(legSync.status).toBe('synced');
        expect((await readGitSourceHolds(engine, { sourceIds: [legSrcB] }))[0]?.holds[0]).toMatchObject({
          path: legMoved,
          code: 'page_write_failed',
          meta: { write_failure: { origin: 'image_rename_foreign_attachment' } },
        });
        expect(await engine.getPage(legSlug, { sourceId: legSrcB })).not.toBeNull();
        expect(await withCallerAccess(bobAccess, () => callOp('file_list', legSrcB, { slug: legSlug }, true))).toEqual([]);
        await expect(withCallerAccess(bobAccess, () => callOp('file_url', legSrcB, { storage_path: legSlug }, true))).rejects.toThrow(/File not found/);
      }), 240_000);

    test('renaming a private image with a derived_from dependent note is refused so the note stays hidden', () =>
      withEnv(env(), async () => {
        const tag = randomUUID().slice(0, 6);
        // 2. Same-source note inheriting visibility:private via derived_from must not be exposed by renaming the private image.
        const depOld = `photos/priv-dep-old-${tag}.png`;
        const depNew = `photos/priv-dep-new-${tag}.png`;
        const summarySlug = `notes/derived-summary-${tag}`;
        const { sourceId: depSrc, root: depRoot } = await setupManagedSource({
          [depOld]: pngWithTag(`priv-dep-img-${tag}`),
          [`${summarySlug}.md`]: `---\ntype: note\ntitle: Derived Summary\nderived_from:\n  - ${depOld}\n---\n# Summary\n\nSecret summary.\n`,
        });
        expect((await performManagedSync(engine, { sourceId: depSrc, noPull: true })).status).toBe('first_sync');
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await executeRawJsonb(
          engine,
          'UPDATE pages SET frontmatter = frontmatter || $3::jsonb WHERE source_id = $1 AND slug = $2',
          [depSrc, depOld],
          [{ visibility: 'private' }],
        );
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        const depSnap = (await engine.readPageSnapshot(depOld, { sourceId: depSrc, includeDeleted: true }))!;
        await engine.executeRaw(
          "UPDATE op_checkpoints SET completed_keys = jsonb_set(completed_keys, '{0,revision}', to_jsonb($2::text)) WHERE op = 'sync-import-provenance' AND (completed_keys->0->>'page_id')::bigint = $1",
          [depSnap.page.id, depSnap.revision],
        );
        // Confirm summary is hidden from unauthorized remote callers before rename.
        expect(await callOp('list_pages', depSrc, { type: 'note' }, true)).toEqual([]);
        git(depRoot, 'mv', depOld, depNew);
        commit(depRoot, 'attempt renaming private image with derived_from dependent');
        const depSync = await performManagedSync(engine, { sourceId: depSrc, noPull: true });
        expect(depSync.status).toBe('synced');
        expect((await readGitSourceHolds(engine, { sourceIds: [depSrc] }))[0]?.holds[0]).toMatchObject({
          path: depNew,
          code: 'page_write_failed',
          meta: { write_failure: { origin: 'image_rename_derived_from' } },
        });
        expect(await engine.getPage(depOld, { sourceId: depSrc })).not.toBeNull();
        expect(await callOp('list_pages', depSrc, { type: 'note' }, true)).toEqual([]);

      }), 240_000);

    test('retyped question and atom images preserve type-based default privacy and derived-origin keys across rename and re-import', () =>
      withEnv(env(), async () => {
        const tag = randomUUID().slice(0, 6);
        // 3. Retyped image (page_kind='image', type='question' or 'atom' with no explicit visibility) preserves
        // type-based default privacy and derived-origin keys across managed rename and direct re-import.
        const qOld = `notes/retyped-q-old-${tag}.png`;
        const qNew = `notes/retyped-q-new-${tag}.png`;
        const { sourceId: qSrc, root: qRoot } = await setupManagedSource({
          [qOld]: pngWithTag(`retyped-q-${tag}`),
        });
        expect((await performManagedSync(engine, { sourceId: qSrc, noPull: true })).status).toBe('first_sync');
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw("UPDATE pages SET type = 'question' WHERE source_id = $1 AND slug = $2", [qSrc, qOld]);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        const qSnap = (await engine.readPageSnapshot(qOld, { sourceId: qSrc, includeDeleted: true }))!;
        await engine.executeRaw(
          "UPDATE op_checkpoints SET completed_keys = jsonb_set(completed_keys, '{0,revision}', to_jsonb($2::text)) WHERE op = 'sync-import-provenance' AND (completed_keys->0->>'page_id')::bigint = $1",
          [qSnap.page.id, qSnap.revision],
        );
        const qPdf = join(home, `retyped-q-${tag}.pdf`);
        writeFileSync(qPdf, Buffer.from(`retyped-q-secret-${tag}`));
        const qUp = await callOp('file_upload', qSrc, { path: qPdf, page_slug: qOld });
        const qAttPath = String(qUp.storage_path);
        await engine.putRawData(qOld, 'question-meta', { secret: `q-raw-${tag}` }, { sourceId: qSrc });
        expect(await callOp('file_list', qSrc, { slug: qOld }, true)).toEqual([]);
        await expect(callOp('file_url', qSrc, { storage_path: qAttPath }, true)).rejects.toThrow(/File not found/);
        expect(await callOp('get_raw_data', qSrc, { slug: qOld }, true)).toEqual([]);

        git(qRoot, 'mv', qOld, qNew);
        commit(qRoot, 'rename retyped question image');
        const qSync = await performManagedSync(engine, { sourceId: qSrc, noPull: true });
        expect(qSync.status).toBe('synced');
        expect(qSync.renamed).toBe(1);
        const [qRow] = await engine.executeRaw<{ type: string; page_kind: string }>(
          'SELECT type, page_kind FROM pages WHERE source_id = $1 AND slug = $2',
          [qSrc, qNew],
        );
        expect(qRow).toEqual({ type: 'question', page_kind: 'image' });
        expect(await callOp('file_list', qSrc, { slug: qNew }, true)).toEqual([]);
        await expect(callOp('file_url', qSrc, { storage_path: qAttPath }, true)).rejects.toThrow(/File not found/);
        expect(await callOp('get_raw_data', qSrc, { slug: qNew }, true)).toEqual([]);

        // Direct re-import of a retyped atom image preserves type='atom' and source_slug.
        const classicAtom = await setupClassicSource();
        const atomRel = `notes/retyped-atom-${tag}.png`;
        const atomFile = join(classicAtom.root, atomRel);
        writeRepoFile(classicAtom.root, atomRel, pngWithTag(`retyped-atom-v1-${tag}`));
        expect((await importImageFile(engine, atomFile, atomRel, { sourceId: classicAtom.sourceId, noEmbed: true })).status).toBe('imported');
        await executeRawJsonb(
          engine,
          "UPDATE pages SET type = 'atom', frontmatter = frontmatter || $3::jsonb WHERE source_id = $1 AND slug = $2",
          [classicAtom.sourceId, atomRel],
          [{ source_slug: 'notes/private-origin' }],
        );
        writeRepoFile(classicAtom.root, atomRel, pngWithTag(`retyped-atom-v2-${tag}`));
        expect((await importImageFile(engine, atomFile, atomRel, { sourceId: classicAtom.sourceId, noEmbed: true })).status).toBe('imported');
        const [atomRow] = await engine.executeRaw<{ type: string; page_kind: string; frontmatter: Record<string, unknown> }>(
          'SELECT type, page_kind, frontmatter FROM pages WHERE source_id = $1 AND slug = $2',
          [classicAtom.sourceId, atomRel],
        );
        expect(atomRow?.type).toBe('atom');
        expect(atomRow?.page_kind).toBe('image');
        expect(atomRow?.frontmatter?.source_slug).toBe('notes/private-origin');
      }), 240_000);

    test('page purge reports surviving git-lane (.raw) attachments as incomplete residuals without deleting unrelated backend objects', () =>
      withEnv(env(), async () => {
        const tag = randomUUID().slice(0, 6);
        const slugNoStore = `notes/git-raw-nostore-${tag}`;
        const gitRelNoStore = `notes/.raw/git-raw-nostore-${tag}/secret.pdf`;
        const { sourceId: src1, root: root1 } = await setupManagedSource({
          [`${slugNoStore}.md`]: '---\ntype: note\ntitle: Git Raw Scrub\n---\n# Git Raw Scrub\n\nSensitive note.\n',
        });
        expect((await performManagedSync(engine, { sourceId: src1, noPull: true })).status).toBe('first_sync');
        const page1 = (await engine.getPage(slugNoStore, { sourceId: src1 }))!;
        const secretBytes = Buffer.from(`private-git-raw-${tag}`);
        writeRepoFile(root1, gitRelNoStore, secretBytes);
        await engine.upsertFile({
          source_id: src1,
          page_slug: slugNoStore,
          page_id: page1.id,
          filename: 'secret.pdf',
          storage_path: gitRelNoStore,
          mime_type: 'application/pdf',
          size_bytes: secretBytes.length,
          content_hash: sha(secretBytes),
          metadata: { storage: 'git' },
        });
        const snap1 = await engine.readPageSnapshot(slugNoStore, { sourceId: src1, includeDeleted: true });
        // Explicitly purge with NO storage backend configured (the typical upload-raw setup).
        const ctxNoStorage: OperationContext = {
          engine,
          config: { engine: backend, embedding_disabled: true } as never,
          logger: { info() {}, warn() {}, error() {} },
          dryRun: false,
          remote: false,
          sourceId: src1,
        };
        const purged1 = await withEnv(env(), () =>
          operationsByName.delete_page!.handler(ctxNoStorage, {
            slug: slugNoStore,
            purge: true,
            request_id: randomUUID(),
            expected_revision: snap1!.revision,
          }),
        ) as Record<string, any>;
        expect(purged1.status).toBe('purged');
        expect(purged1.purge.removed.files).toBe(1);
        expect(purged1.purge.blobs_deleted).toBe(0);
        expect(purged1.purge.blobs_remaining).toEqual([gitRelNoStore]);
        const stores1 = (purged1.receipt?.stores ?? []) as Array<{ store: string; status: string; items?: string[] }>;
        expect(stores1.find(s => s.store === 'file_blobs')).toMatchObject({
          store: 'file_blobs',
          status: 'incomplete',
          items: [gitRelNoStore],
        });
        expect(purged1.receipt?.completion).toBe('incomplete');
        expect(purged1.receipt?.exit_code).toBe(75);
        expect(readFileSync(join(root1, gitRelNoStore))).toEqual(secretBytes);

        // Mixed page: 1 real backend blob + 1 surviving git-lane attachment on disk + unrelated backend blob at git-lane key.
        const slugMixed = `notes/git-raw-mixed-${tag}`;
        const gitRelMixed = `notes/.raw/git-raw-mixed-${tag}/private.pdf`;
        const { sourceId: src2, root: root2 } = await setupManagedSource({
          [`${slugMixed}.md`]: '---\ntype: note\ntitle: Mixed Attachments\n---\n# Mixed Attachments\n\nBody.\n',
        });
        expect((await performManagedSync(engine, { sourceId: src2, noPull: true })).status).toBe('first_sync');
        const page2 = (await engine.getPage(slugMixed, { sourceId: src2 }))!;
        const localUpload = join(home, `upload-mixed-${tag}.pdf`);
        writeFileSync(localUpload, Buffer.from(`backend-pdf-${tag}`));
        const uploaded = await callOp('file_upload', src2, { path: localUpload, page_slug: slugMixed });
        expect(uploaded.status).toBe('uploaded');
        const backendStoragePath = String(uploaded.storage_path);
        const mixedGitBytes = Buffer.from(`mixed-git-raw-${tag}`);
        writeRepoFile(root2, gitRelMixed, mixedGitBytes);
        await engine.upsertFile({
          source_id: src2,
          page_slug: slugMixed,
          page_id: page2.id,
          filename: 'private.pdf',
          storage_path: gitRelMixed,
          mime_type: 'application/pdf',
          size_bytes: mixedGitBytes.length,
          content_hash: sha(mixedGitBytes),
          metadata: { storage: 'git' },
        });
        // Put an unrelated object in the local storage backend at the exact same key as the git-lane file.
        const unrelatedBackendObj = Buffer.from(`unrelated-backend-at-git-key-${tag}`);
        mkdirSync(join(storageDir, gitRelMixed, '..'), { recursive: true });
        writeFileSync(join(storageDir, gitRelMixed), unrelatedBackendObj);

        const snap2 = await engine.readPageSnapshot(slugMixed, { sourceId: src2, includeDeleted: true });
        const purged2 = await callOp('delete_page', src2, {
          slug: slugMixed,
          purge: true,
          request_id: randomUUID(),
          expected_revision: snap2!.revision,
        });
        expect(purged2.status).toBe('purged');
        expect(purged2.purge.removed.files).toBe(2);
        expect(purged2.purge.blobs_deleted).toBe(1);
        expect(purged2.purge.blobs_remaining).toEqual([gitRelMixed]);
        const stores2 = (purged2.receipt?.stores ?? []) as Array<{ store: string; status: string; items?: string[] }>;
        expect(stores2.find(s => s.store === 'file_blobs')).toMatchObject({
          store: 'file_blobs',
          status: 'incomplete',
          items: [gitRelMixed],
        });
        expect(purged2.receipt?.completion).toBe('incomplete');
        expect(purged2.receipt?.exit_code).toBe(75);
        expect(existsSync(join(storageDir, backendStoragePath))).toBe(false);
        expect(readFileSync(join(storageDir, gitRelMixed))).toEqual(unrelatedBackendObj);
        expect(readFileSync(join(root2, gitRelMixed))).toEqual(mixedGitBytes);

        // Fail-closed: if the git-lane path cannot be verified (escaping path), report it as incomplete without touching storage.
        const slugBad = `notes/git-raw-escape-${tag}`;
        const badGitPath = `../escape-${tag}.pdf`;
        const { sourceId: src3 } = await setupManagedSource({
          [`${slugBad}.md`]: '---\ntype: note\ntitle: Escape Path\n---\n# Escape Path\n\nBody.\n',
        });
        expect((await performManagedSync(engine, { sourceId: src3, noPull: true })).status).toBe('first_sync');
        const page3 = (await engine.getPage(slugBad, { sourceId: src3 }))!;
        await engine.upsertFile({
          source_id: src3,
          page_slug: slugBad,
          page_id: page3.id,
          filename: `escape-${tag}.pdf`,
          storage_path: badGitPath,
          mime_type: 'application/pdf',
          size_bytes: 5,
          content_hash: sha('escape'),
          metadata: { storage: 'git' },
        });
        const snap3 = await engine.readPageSnapshot(slugBad, { sourceId: src3, includeDeleted: true });
        const purged3 = await callOp('delete_page', src3, {
          slug: slugBad,
          purge: true,
          request_id: randomUUID(),
          expected_revision: snap3!.revision,
        });
        expect(purged3.status).toBe('purged');
        expect(purged3.purge.blobs_deleted).toBe(0);
        expect(purged3.purge.blobs_remaining).toEqual([badGitPath]);
        const stores3 = (purged3.receipt?.stores ?? []) as Array<{ store: string; status: string; items?: string[] }>;
        expect(stores3.find(s => s.store === 'file_blobs')).toMatchObject({
          store: 'file_blobs',
          status: 'incomplete',
          items: [badGitPath],
        });
        expect(purged3.receipt?.completion).toBe('incomplete');
        expect(purged3.receipt?.exit_code).toBe(75);

        // Stale sources.local_path after cross-host writer transfer: worktree binding still points to the live checkout.
        const slugTransfer = `notes/git-raw-transfer-${tag}`;
        const gitRelTransfer = `notes/.raw/git-raw-transfer-${tag}/transferred.pdf`;
        const { sourceId: src4, root: root4 } = await setupManagedSource({
          [`${slugTransfer}.md`]: '---\ntype: note\ntitle: Transferred Root\n---\n# Transferred Root\n\nBody.\n',
        });
        expect((await performManagedSync(engine, { sourceId: src4, noPull: true })).status).toBe('first_sync');
        const page4 = (await engine.getPage(slugTransfer, { sourceId: src4 }))!;
        const transferBytes = Buffer.from(`transferred-secret-${tag}`);
        writeRepoFile(root4, gitRelTransfer, transferBytes);
        await engine.upsertFile({
          source_id: src4,
          page_slug: slugTransfer,
          page_id: page4.id,
          filename: 'transferred.pdf',
          storage_path: gitRelTransfer,
          mime_type: 'application/pdf',
          size_bytes: transferBytes.length,
          content_hash: sha(transferBytes),
          metadata: { storage: 'git' },
        });
        // Simulate acceptWriterTransfer: sources.local_path still points to the old host's missing path, while
        // this host's worktree binding owns root4.
        const missingOldRoot = join(home, `missing-old-host-${tag}`);
        await engine.transaction(async tx => {
          await tx.executeRaw("SELECT set_config('gbrain.topology_change', 'on', true)");
          await tx.executeRaw('UPDATE sources SET local_path = $2 WHERE id = $1', [src4, missingOldRoot]);
        });
        const snap4 = await engine.readPageSnapshot(slugTransfer, { sourceId: src4, includeDeleted: true });
        const ctxNoStorage4: OperationContext = {
          engine,
          config: { engine: backend, embedding_disabled: true } as never,
          logger: { info() {}, warn() {}, error() {} },
          dryRun: false,
          remote: false,
          sourceId: src4,
        };
        const purged4 = await withEnv(env(), () =>
          operationsByName.delete_page!.handler(ctxNoStorage4, {
            slug: slugTransfer,
            purge: true,
            request_id: randomUUID(),
            expected_revision: snap4!.revision,
          }),
        ) as Record<string, any>;
        expect(purged4.status).toBe('purged');
        expect(purged4.purge.blobs_remaining).toEqual([gitRelTransfer]);
        const stores4 = (purged4.receipt?.stores ?? []) as Array<{ store: string; status: string; items?: string[] }>;
        expect(stores4.find(s => s.store === 'file_blobs')).toMatchObject({
          store: 'file_blobs',
          status: 'incomplete',
          items: [gitRelTransfer],
        });
        expect(purged4.receipt?.completion).toBe('incomplete');
        expect(purged4.receipt?.exit_code).toBe(75);
        // Git-lane attachment recorded under sync.repo_path (.sources/<id>/...) before the source was rooted at .sources/<id>
        // must still report as incomplete rather than returning ENOENT under the new source root.
        const slugRooted = `notes/git-raw-rerooted-${tag}`;
        const relUnderRepoPath = `.sources/${src4}/notes/.raw/git-raw-rerooted-${tag}/secret.pdf`;
        const { sourceId: src5 } = await setupManagedSource({
          [`${slugRooted}.md`]: '---\ntype: note\ntitle: Rerooted Git Raw\n---\n# Rerooted Git Raw\n\nBody.\n',
        });
        expect((await performManagedSync(engine, { sourceId: src5, noPull: true })).status).toBe('first_sync');
        const page5 = (await engine.getPage(slugRooted, { sourceId: src5 }))!;
        await engine.upsertFile({
          source_id: src5,
          page_slug: slugRooted,
          page_id: page5.id,
          filename: 'secret.pdf',
          storage_path: relUnderRepoPath,
          mime_type: 'application/pdf',
          size_bytes: 16,
          content_hash: sha('rerooted-secret'),
          metadata: { storage: 'git' },
        });
        const snap5 = await engine.readPageSnapshot(slugRooted, { sourceId: src5, includeDeleted: true });
        const ctxNoStorage5: OperationContext = {
          engine,
          config: { engine: backend, embedding_disabled: true } as never,
          logger: { info() {}, warn() {}, error() {} },
          dryRun: false,
          remote: false,
          sourceId: src5,
        };
        const purged5 = await withEnv(env(), () =>
          operationsByName.delete_page!.handler(ctxNoStorage5, {
            slug: slugRooted,
            purge: true,
            request_id: randomUUID(),
            expected_revision: snap5!.revision,
          }),
        ) as Record<string, any>;
        expect(purged5.status).toBe('purged');
        expect(purged5.purge.blobs_remaining).toEqual([relUnderRepoPath]);
        const stores5 = (purged5.receipt?.stores ?? []) as Array<{ store: string; status: string; items?: string[] }>;
        expect(stores5.find(s => s.store === 'file_blobs')).toMatchObject({
          store: 'file_blobs',
          status: 'incomplete',
          items: [relUnderRepoPath],
        });
        expect(purged5.receipt?.completion).toBe('incomplete');
        expect(purged5.receipt?.exit_code).toBe(75);

        // Legacy #2339 double-encoded JSONB string metadata ('{"storage":"git"}' on Markdown, '{"storage":"local"}' on image):
        // git-string row must NEVER unlink unrelated backend bytes and MUST report blobs_remaining;
        // local-string attachment on an image page MUST delete its backend object rather than leaking behind in repo_blobs.
        const slugStrGit = `notes/str-git-${tag}`;
        const strGitPath = `notes/.raw/str-git-${tag}/doc.pdf`;
        const { sourceId: src6 } = await setupManagedSource({
          [`${slugStrGit}.md`]: '---\ntype: note\ntitle: String Git Meta\n---\n# String Git Meta\n',
        });
        expect((await performManagedSync(engine, { sourceId: src6, noPull: true })).status).toBe('first_sync');
        const page6 = (await engine.getPage(slugStrGit, { sourceId: src6 }))!;
        const unrelatedStrObj = Buffer.from(`unrelated-str-git-obj-${tag}`);
        mkdirSync(join(storageDir, strGitPath, '..'), { recursive: true });
        writeFileSync(join(storageDir, strGitPath), unrelatedStrObj);
        await engine.executeRaw(
          `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
           VALUES ($1, $2, $3, 'doc.pdf', $4, 'application/pdf', 10, $5, to_jsonb($6::text))`,
          [src6, slugStrGit, page6.id, strGitPath, sha('str-git-doc'), JSON.stringify({ storage: 'git' })],
        );
        const snap6 = await engine.readPageSnapshot(slugStrGit, { sourceId: src6, includeDeleted: true });
        const purged6 = await callOp('delete_page', src6, {
          slug: slugStrGit,
          purge: true,
          request_id: randomUUID(),
          expected_revision: snap6!.revision,
        });
        expect(purged6.status).toBe('purged');
        expect(purged6.purge.blobs_deleted).toBe(0);
        expect(purged6.purge.blobs_remaining).toEqual([strGitPath]);
        expect(purged6.receipt?.completion).toBe('incomplete');
        expect(purged6.receipt?.exit_code).toBe(75);
        expect(readFileSync(join(storageDir, strGitPath))).toEqual(unrelatedStrObj);

        const imgStrLocalSlug = `photos/str-local-${tag}.png`;
        const strLocalAttPath = `${imgStrLocalSlug}/backend-att.pdf`;
        const { sourceId: src7 } = await setupManagedSource({
          [imgStrLocalSlug]: pngWithTag(`str-local-img-${tag}`),
        });
        expect((await performManagedSync(engine, { sourceId: src7, noPull: true })).status).toBe('first_sync');
        const page7 = (await engine.getPage(imgStrLocalSlug, { sourceId: src7 }))!;
        const strLocalAttBytes = Buffer.from(`str-local-att-bytes-${tag}`);
        mkdirSync(join(storageDir, strLocalAttPath, '..'), { recursive: true });
        writeFileSync(join(storageDir, strLocalAttPath), strLocalAttBytes);
        await engine.executeRaw(
          `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
           VALUES ($1, $2, $3, 'backend-att.pdf', $4, 'application/pdf', $5, $6, to_jsonb($7::text))`,
          [src7, imgStrLocalSlug, page7.id, strLocalAttPath, strLocalAttBytes.length, sha(strLocalAttBytes), JSON.stringify({ storage: 'local' })],
        );
        const snap7 = await engine.readPageSnapshot(imgStrLocalSlug, { sourceId: src7, includeDeleted: true });
        const purged7 = await callOp('delete_page', src7, {
          slug: imgStrLocalSlug,
          purge: true,
          request_id: randomUUID(),
          expected_revision: snap7!.revision,
        });
        expect(purged7.status).toBe('purged');
        expect(purged7.purge.blobs_deleted).toBe(1);
        expect(purged7.purge.blobs_remaining).toEqual([imgStrLocalSlug]);
        expect(existsSync(join(storageDir, strLocalAttPath))).toBe(false);
      }), 180_000);

    test('page purge reports surviving images for git-root subdirectory sources, external imports, and declined files rows', () =>
      withEnv(env(), async () => {
        const tag = randomUUID().slice(0, 6);
        const setupGitRootSubdirSource = async (subdir: string, files: Record<string, string | Buffer>) => {
          const sourceId = `g${randomUUID().replace(/-/g, '').slice(0, 14)}`;
          const repoRoot = join(home, `repo-${sourceId}`);
          const subRoot = join(repoRoot, subdir);
          mkdirSync(subRoot, { recursive: true });
          git(repoRoot, 'init', '-q');
          for (const [rel, body] of Object.entries(files)) writeRepoFile(repoRoot, rel, body);
          commit(repoRoot, 'initial');
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [sourceId, subRoot]);
          await writeSlugRootMode(engine, sourceId, 'git-root');
          await claimWorktree(engine, sourceId, subRoot);
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
          return { sourceId, repoRoot, subRoot };
        };

        const purgeNoStorage = (sourceId: string, slug: string, expectedRevision: string) => {
          const ctxNoStorage: OperationContext = {
            engine,
            config: { engine: backend, embedding_disabled: true } as never,
            logger: { info() {}, warn() {}, error() {} },
            dryRun: false,
            remote: false,
            sourceId,
          };
          return withEnv(env(), () =>
            operationsByName.delete_page!.handler(ctxNoStorage, {
              slug,
              purge: true,
              request_id: randomUUID(),
              expected_revision: expectedRevision,
            }),
          ) as Promise<Record<string, any>>;
        };

        // 1. Subdirectory source pinned to slug_root_mode=git-root (both marked AND pre-upgrade legacy {} metadata with local storage configured).
        const gitRootRel = `brain/photos/private-${tag}.png`;
        const { sourceId: grSrc } = await setupGitRootSubdirSource('brain', {
          [gitRootRel]: pngWithTag(`git-root-private-${tag}`),
        });
        expect((await performManagedSync(engine, { sourceId: grSrc, noPull: true })).status).toBe('first_sync');
        const grSnap = await engine.readPageSnapshot(gitRootRel, { sourceId: grSrc, includeDeleted: true });
        const grPurged = await purgeNoStorage(grSrc, gitRootRel, grSnap!.revision);
        expect(grPurged.status).toBe('purged');
        expect(grPurged.purge.blobs_remaining).toEqual([gitRootRel]);
        const grStores = (grPurged.receipt?.stores ?? []) as Array<{ store: string; status: string; items?: string[] }>;
        expect(grStores.find(s => s.store === 'file_blobs')).toMatchObject({
          store: 'file_blobs',
          status: 'incomplete',
          items: [gitRootRel],
        });
        expect(grPurged.receipt?.completion).toBe('incomplete');
        expect(grPurged.receipt?.exit_code).toBe(75);

        const grLegacyRel = `brain/photos/legacy-${tag}.png`;
        const { sourceId: grLegacySrc } = await setupGitRootSubdirSource('brain', {
          [grLegacyRel]: pngWithTag(`git-root-legacy-${tag}`),
        });
        expect((await performManagedSync(engine, { sourceId: grLegacySrc, noPull: true })).status).toBe('first_sync');
        // Attach an explicit backend file to the same legacy image page (must still be deleted on purge)
        // AND place an unrelated backend object at the unmarked legacy image-source key (must survive purge).
        const grLegacyPage = (await engine.getPage(grLegacyRel, { sourceId: grLegacySrc }))!;
        const explicitAttKey = `explicit-att-${tag}/notes.pdf`;
        const explicitAttBytes = Buffer.from(`explicit-backend-attachment-${tag}`);
        mkdirSync(join(storageDir, explicitAttKey, '..'), { recursive: true });
        writeFileSync(join(storageDir, explicitAttKey), explicitAttBytes);
        await engine.upsertFile({
          source_id: grLegacySrc,
          page_slug: grLegacyRel,
          page_id: grLegacyPage.id,
          filename: 'notes.pdf',
          storage_path: explicitAttKey,
          mime_type: 'application/pdf',
          size_bytes: explicitAttBytes.length,
          content_hash: sha(explicitAttBytes),
          metadata: { storage: 'local' },
        });
        expect(existsSync(join(storageDir, explicitAttKey))).toBe(true);
        const unrelatedGrBytes = Buffer.from(`unrelated-uploaded-object-at-legacy-gr-${tag}`);
        mkdirSync(join(storageDir, grLegacyRel, '..'), { recursive: true });
        writeFileSync(join(storageDir, grLegacyRel), unrelatedGrBytes);
        await executeRawJsonb(engine, 'UPDATE files SET metadata = $2::jsonb WHERE storage_path = $1', [grLegacyRel], [{}]);
        const grLegacySnap = await engine.readPageSnapshot(grLegacyRel, { sourceId: grLegacySrc, includeDeleted: true });
        // Purge WITH local storage configured (pre-upgrade upgraded-brain scenario).
        const grLegacyPurged = await callOp('delete_page', grLegacySrc, {
          slug: grLegacyRel,
          purge: true,
          request_id: randomUUID(),
          expected_revision: grLegacySnap!.revision,
        });
        expect(grLegacyPurged.status).toBe('purged');
        // Explicit backend attachment is deleted; unrelated backend object at the legacy {} image key survives intact.
        expect(existsSync(join(storageDir, explicitAttKey))).toBe(false);
        expect(existsSync(join(storageDir, grLegacyRel))).toBe(true);
        expect(readFileSync(join(storageDir, grLegacyRel))).toEqual(unrelatedGrBytes);
        expect(grLegacyPurged.purge.blobs_deleted).toBe(1);

        // An explicit metadata.storage='local' row even at the image's own source_path IS still deleted from storage.
        const grExplicitSameRel = `brain/photos/explicit-same-${tag}.png`;
        const { sourceId: grExplicitSameSrc } = await setupGitRootSubdirSource('brain', {
          [grExplicitSameRel]: pngWithTag(`git-root-explicit-same-${tag}`),
        });
        expect((await performManagedSync(engine, { sourceId: grExplicitSameSrc, noPull: true })).status).toBe('first_sync');
        mkdirSync(join(storageDir, grExplicitSameRel, '..'), { recursive: true });
        writeFileSync(join(storageDir, grExplicitSameRel), Buffer.from(`explicit-same-key-${tag}`));
        await executeRawJsonb(engine, 'UPDATE files SET metadata = $2::jsonb WHERE storage_path = $1', [grExplicitSameRel], [{ storage: 'local' }]);
        const grExplicitSameSnap = await engine.readPageSnapshot(grExplicitSameRel, { sourceId: grExplicitSameSrc, includeDeleted: true });
        const grExplicitSamePurged = await callOp('delete_page', grExplicitSameSrc, {
          slug: grExplicitSameRel,
          purge: true,
          request_id: randomUUID(),
          expected_revision: grExplicitSameSnap!.revision,
        });
        expect(grExplicitSamePurged.status).toBe('purged');
        expect(existsSync(join(storageDir, grExplicitSameRel))).toBe(false);
        expect(grExplicitSamePurged.purge.blobs_deleted).toBe(1);
        expect(grExplicitSamePurged.purge.blobs_remaining).toEqual([grExplicitSameRel]);
        expect(grLegacyPurged.purge.blobs_remaining).toEqual([grLegacyRel]);
        const grLegacyStores = (grLegacyPurged.receipt?.stores ?? []) as Array<{ store: string; status: string; items?: string[] }>;
        expect(grLegacyStores.find(s => s.store === 'file_blobs')).toMatchObject({
          store: 'file_blobs',
          status: 'incomplete',
          items: [grLegacyRel],
        });
        expect(grLegacyPurged.receipt?.completion).toBe('incomplete');
        expect(grLegacyPurged.receipt?.exit_code).toBe(75);

        // 2. Classic image imported from an external folder outside sourceRoot (both marked AND legacy {} metadata with local storage configured).
        const extSrc = await setupClassicSource();
        const extDir = join(home, `external-pics-${tag}`);
        const extRel = `trip/private-${tag}.png`;
        const extLegacyRel = `trip/legacy-${tag}.png`;
        writeRepoFile(extDir, extRel, pngWithTag(`external-private-${tag}`));
        writeRepoFile(extDir, extLegacyRel, pngWithTag(`external-legacy-${tag}`));
        expect((await importImageFile(engine, join(extDir, extRel), extRel, { sourceId: extSrc.sourceId, noEmbed: true })).status).toBe('imported');
        expect((await importImageFile(engine, join(extDir, extLegacyRel), extLegacyRel, { sourceId: extSrc.sourceId, noEmbed: true })).status).toBe('imported');
        await executeRawJsonb(engine, 'UPDATE files SET metadata = $2::jsonb WHERE storage_path = $1', [extLegacyRel], [{}]);
        git(extSrc.root, 'init', '-q');
        writeRepoFile(extSrc.root, 'README.md', '# Ext\n');
        commit(extSrc.root, 'initial');
        await claimWorktree(engine, extSrc.sourceId, extSrc.root);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        const extSnap = await engine.readPageSnapshot(extRel, { sourceId: extSrc.sourceId, includeDeleted: true });
        const extPurged = await purgeNoStorage(extSrc.sourceId, extRel, extSnap!.revision);
        expect(extPurged.status).toBe('purged');
        expect(extPurged.purge.blobs_remaining).toEqual([extRel]);
        const extStores = (extPurged.receipt?.stores ?? []) as Array<{ store: string; status: string; items?: string[] }>;
        expect(extStores.find(s => s.store === 'file_blobs')).toMatchObject({
          store: 'file_blobs',
          status: 'incomplete',
          items: [extRel],
        });
        expect(extPurged.receipt?.completion).toBe('incomplete');
        expect(extPurged.receipt?.exit_code).toBe(75);

        const unrelatedExtBytes = Buffer.from(`unrelated-uploaded-object-at-legacy-ext-${tag}`);
        mkdirSync(join(storageDir, extLegacyRel, '..'), { recursive: true });
        writeFileSync(join(storageDir, extLegacyRel), unrelatedExtBytes);
        const extLegacySnap = await engine.readPageSnapshot(extLegacyRel, { sourceId: extSrc.sourceId, includeDeleted: true });
        const extLegacyPurged = await callOp('delete_page', extSrc.sourceId, {
          slug: extLegacyRel,
          purge: true,
          request_id: randomUUID(),
          expected_revision: extLegacySnap!.revision,
        });
        expect(extLegacyPurged.status).toBe('purged');
        expect(existsSync(join(storageDir, extLegacyRel))).toBe(true);
        expect(readFileSync(join(storageDir, extLegacyRel))).toEqual(unrelatedExtBytes);
        expect(extLegacyPurged.purge.blobs_deleted).toBe(0);
        expect(extLegacyPurged.purge.blobs_remaining).toEqual([extLegacyRel]);
        const extLegacyStores = (extLegacyPurged.receipt?.stores ?? []) as Array<{ store: string; status: string; items?: string[] }>;
        expect(extLegacyStores.find(s => s.store === 'file_blobs')).toMatchObject({
          store: 'file_blobs',
          status: 'incomplete',
          items: [extLegacyRel],
        });
        expect(extLegacyPurged.receipt?.completion).toBe('incomplete');
        expect(extLegacyPurged.receipt?.exit_code).toBe(75);

        // 3. Image whose files row was declined by cross-source ownership guard: purge still reports it as incomplete.
        const dupRel = `brain/photos/dup-${tag}.png`;
        const { sourceId: dupSrcA } = await setupGitRootSubdirSource('brain', {
          [dupRel]: pngWithTag(`dup-a-${tag}`),
        });
        const { sourceId: dupSrcB } = await setupGitRootSubdirSource('brain', {
          [dupRel]: pngWithTag(`dup-b-${tag}`),
        });
        expect((await performManagedSync(engine, { sourceId: dupSrcA, noPull: true })).status).toBe('first_sync');
        expect((await performManagedSync(engine, { sourceId: dupSrcB, noPull: true })).status).toBe('first_sync');
        expect(await engine.getFile(dupSrcB, dupRel)).toBeNull();
        await engine.transaction(async tx => {
          await tx.executeRaw("SELECT set_config('gbrain.topology_change', 'on', true)");
          await tx.executeRaw('UPDATE sources SET local_path = $2 WHERE id = $1', [dupSrcB, join(home, `stale-dupb-${tag}`)]);
        });
        // Retyping a synced image (e.g. schema unification: type='photo', page_kind='image') must keep the missing-file-row residual fallback intact.
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw("UPDATE pages SET type = 'photo' WHERE source_id = $1 AND slug = $2", [dupSrcB, dupRel]);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        const dupSnapB = await engine.readPageSnapshot(dupRel, { sourceId: dupSrcB, includeDeleted: true });
        const dupPurgedB = await purgeNoStorage(dupSrcB, dupRel, dupSnapB!.revision);
        expect(dupPurgedB.status).toBe('purged');
        expect(dupPurgedB.purge.blobs_remaining).toEqual([dupRel]);
        const dupStoresB = (dupPurgedB.receipt?.stores ?? []) as Array<{ store: string; status: string; items?: string[] }>;
        expect(dupStoresB.find(s => s.store === 'file_blobs')).toMatchObject({
          store: 'file_blobs',
          status: 'incomplete',
          items: [dupRel],
        });
        expect(dupPurgedB.receipt?.completion).toBe('incomplete');
        expect(dupPurgedB.receipt?.exit_code).toBe(75);

        // 4. Pre-upgrade NULL source_path image page with unmarked {} row: unrelated backend object survives and receipt reports slug remaining.
        const nullSpRel = `brain/photos/null-sp-${tag}.png`;
        const { sourceId: nullSpSrc } = await setupGitRootSubdirSource('brain', {
          [nullSpRel]: pngWithTag(`null-sp-${tag}`),
        });
        expect((await performManagedSync(engine, { sourceId: nullSpSrc, noPull: true })).status).toBe('first_sync');
        const unrelatedNullSpBytes = Buffer.from(`unrelated-null-sp-object-${tag}`);
        mkdirSync(join(storageDir, nullSpRel, '..'), { recursive: true });
        writeFileSync(join(storageDir, nullSpRel), unrelatedNullSpBytes);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw('UPDATE pages SET source_path = NULL WHERE source_id = $1 AND slug = $2', [nullSpSrc, nullSpRel]);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        await executeRawJsonb(engine, 'UPDATE files SET metadata = $2::jsonb WHERE storage_path = $1', [nullSpRel], [{}]);
        const nullSpSnap = await engine.readPageSnapshot(nullSpRel, { sourceId: nullSpSrc, includeDeleted: true });
        const nullSpPurged = await callOp('delete_page', nullSpSrc, {
          slug: nullSpRel,
          purge: true,
          request_id: randomUUID(),
          expected_revision: nullSpSnap!.revision,
        });
        expect(nullSpPurged.status).toBe('purged');
        expect(existsSync(join(storageDir, nullSpRel))).toBe(true);
        expect(readFileSync(join(storageDir, nullSpRel))).toEqual(unrelatedNullSpBytes);
        expect(nullSpPurged.purge.blobs_deleted).toBe(0);
        expect(nullSpPurged.purge.blobs_remaining).toEqual([nullSpRel]);
        const nullSpStores = (nullSpPurged.receipt?.stores ?? []) as Array<{ store: string; status: string; items?: string[] }>;
        expect(nullSpStores.find(s => s.store === 'file_blobs')).toMatchObject({
          store: 'file_blobs',
          status: 'incomplete',
          items: [nullSpRel],
        });
        expect(nullSpPurged.receipt?.completion).toBe('incomplete');
        expect(nullSpPurged.receipt?.exit_code).toBe(75);

        // 5. Pre-upgrade cross-source collision followed by rename in source B and purge of B must not delete source A's uploaded object or row.
        const crossOldRel = `notes/cross-old-${tag}.png`;
        const crossNewRel = `notes/cross-new-${tag}.png`;
        const { sourceId: crossSrcA } = await setupManagedSource({
          'notes/a-doc.md': '---\ntype: note\ntitle: Source A Doc\n---\n# Source A Doc\n',
        });
        expect((await performManagedSync(engine, { sourceId: crossSrcA, noPull: true })).status).toBe('first_sync');
        const { sourceId: crossSrcB, root: crossRootB } = await setupManagedSource({
          [crossOldRel]: pngWithTag(`cross-b-${tag}`),
        });
        expect((await performManagedSync(engine, { sourceId: crossSrcB, noPull: true })).status).toBe('first_sync');
        const crossPageB = (await engine.getPage(crossOldRel, { sourceId: crossSrcB }))!;
        const crossBytesA = Buffer.from(`source-a-uploaded-bytes-${tag}`);
        mkdirSync(join(storageDir, crossOldRel, '..'), { recursive: true });
        writeFileSync(join(storageDir, crossOldRel), crossBytesA);
        // Simulate pre-upgrade cross-source hijack: row carries source_id = crossSrcA, metadata = {}, page_id = crossPageB.id.
        await executeRawJsonb(
          engine,
          'UPDATE files SET source_id = $2, page_id = $3, metadata = $4::jsonb WHERE storage_path = $1',
          [crossOldRel, crossSrcA, crossPageB.id],
          [{}],
        );
        // Rename B's image in git and sync (keeping crossPageB.id, leaving crossSrcA's row untouched).
        git(crossRootB, 'mv', crossOldRel, crossNewRel);
        commit(crossRootB, 'rename cross image');
        expect((await performManagedSync(engine, { sourceId: crossSrcB, noPull: true })).status).toBe('synced');
        const crossSnapB = await engine.readPageSnapshot(crossNewRel, { sourceId: crossSrcB, includeDeleted: true });
        const crossPurgedB = await callOp('delete_page', crossSrcB, {
          slug: crossNewRel,
          purge: true,
          request_id: randomUUID(),
          expected_revision: crossSnapB!.revision,
        });
        expect(crossPurgedB.status).toBe('purged');
        expect(existsSync(join(storageDir, crossOldRel))).toBe(true);
        expect(readFileSync(join(storageDir, crossOldRel))).toEqual(crossBytesA);
        // Hijacked row is removed (no orphaned page_id=NULL row left readable), while source A's stored bytes survive intact.
        expect(await engine.getFile(crossSrcA, crossOldRel)).toBeNull();
        expect(crossPurgedB.purge.blobs_deleted).toBe(0);
        expect(new Set(crossPurgedB.purge.blobs_remaining)).toEqual(new Set([crossOldRel, crossNewRel]));
        expect(crossPurgedB.receipt?.completion).toBe('incomplete');
        expect(crossPurgedB.receipt?.exit_code).toBe(75);

        // 6. Pre-#13008 cross-source upload rows (explicit metadata.storage='local' or 'git', page_id=B, source_id=A):
        // purging page B must still sweep the row (deleting backend bytes for 'local' and reporting incomplete for 'git').
        const legacyLocalSlug = `notes/pre13008-local-${tag}`;
        const legacyGitSlug = `notes/pre13008-git-${tag}`;
        const { sourceId: preSrcB } = await setupManagedSource({
          [`${legacyLocalSlug}.md`]: '---\ntype: note\ntitle: Pre13008 Local\n---\n# Pre13008 Local\n',
          [`${legacyGitSlug}.md`]: '---\ntype: note\ntitle: Pre13008 Git\n---\n# Pre13008 Git\n',
        });
        expect((await performManagedSync(engine, { sourceId: preSrcB, noPull: true })).status).toBe('first_sync');
        const preLocalPage = (await engine.getPage(legacyLocalSlug, { sourceId: preSrcB }))!;
        const preGitPage = (await engine.getPage(legacyGitSlug, { sourceId: preSrcB }))!;
        const preLocalKey = `${legacyLocalSlug}/private-${tag}.pdf`;
        const preLocalBytes = Buffer.from(`pre13008-local-bytes-${tag}`);
        mkdirSync(join(storageDir, preLocalKey, '..'), { recursive: true });
        writeFileSync(join(storageDir, preLocalKey), preLocalBytes);
        await engine.upsertFile({
          source_id: crossSrcA,
          page_slug: legacyLocalSlug,
          page_id: preLocalPage.id,
          filename: `private-${tag}.pdf`,
          storage_path: preLocalKey,
          mime_type: 'application/pdf',
          size_bytes: preLocalBytes.length,
          content_hash: sha(preLocalBytes),
          metadata: { storage: 'local' },
        });
        const preLocalSnap = await engine.readPageSnapshot(legacyLocalSlug, { sourceId: preSrcB, includeDeleted: true });
        const preLocalPurged = await callOp('delete_page', preSrcB, {
          slug: legacyLocalSlug,
          purge: true,
          request_id: randomUUID(),
          expected_revision: preLocalSnap!.revision,
        });
        expect(preLocalPurged.status).toBe('purged');
        expect(preLocalPurged.purge.removed.files).toBe(1);
        expect(preLocalPurged.purge.blobs_deleted).toBe(1);
        expect(preLocalPurged.purge.blobs_remaining).toEqual([]);
        expect(existsSync(join(storageDir, preLocalKey))).toBe(false);
        expect(await engine.getFile(crossSrcA, preLocalKey)).toBeNull();

        const preGitKey = `notes/.raw/pre13008-git-${tag}/secret.pdf`;
        const preGitBytes = Buffer.from(`pre13008-git-bytes-${tag}`);
        await engine.upsertFile({
          source_id: crossSrcA,
          page_slug: legacyGitSlug,
          page_id: preGitPage.id,
          filename: 'secret.pdf',
          storage_path: preGitKey,
          mime_type: 'application/pdf',
          size_bytes: preGitBytes.length,
          content_hash: sha(preGitBytes),
          metadata: { storage: 'git' },
        });
        const preGitSnap = await engine.readPageSnapshot(legacyGitSlug, { sourceId: preSrcB, includeDeleted: true });
        const preGitPurged = await callOp('delete_page', preSrcB, {
          slug: legacyGitSlug,
          purge: true,
          request_id: randomUUID(),
          expected_revision: preGitSnap!.revision,
        });
        expect(preGitPurged.status).toBe('purged');
        expect(preGitPurged.purge.removed.files).toBe(1);
        expect(preGitPurged.purge.blobs_deleted).toBe(0);
        expect(preGitPurged.purge.blobs_remaining).toEqual([preGitKey]);
        expect(await engine.getFile(crossSrcA, preGitKey)).toBeNull();
        expect(preGitPurged.receipt?.completion).toBe('incomplete');
        expect(preGitPurged.receipt?.exit_code).toBe(75);

        // 7. Classic rename + byte edit with NULL-origin page_versions leaving a legacy {} image files row whose
        // storage_path and content_hash no longer match the current page: purging must NEVER delete an unrelated
        // backend object at that key and must report it in blobs_remaining.
        const classicOldKey = `notes/classic-ren-old-${tag}.png`;
        const classicNewKey = `notes/classic-ren-new-${tag}.png`;
        const { sourceId: classicRenSrc } = await setupManagedSource({
          [classicOldKey]: pngWithTag(`classic-ren-v1-${tag}`),
        });
        expect((await performManagedSync(engine, { sourceId: classicRenSrc, noPull: true })).status).toBe('first_sync');
        const classicRenPage = (await engine.getPage(classicOldKey, { sourceId: classicRenSrc }))!;
        const unrelatedClassicBytes = Buffer.from(`unrelated-backend-at-classic-old-${tag}`);
        mkdirSync(join(storageDir, classicOldKey, '..'), { recursive: true });
        writeFileSync(join(storageDir, classicOldKey), unrelatedClassicBytes);
        await executeRawJsonb(engine, 'UPDATE files SET metadata = $2::jsonb WHERE storage_path = $1', [classicOldKey], [{}]);
        // Simulate classic rename + byte edit: slug, source_path, and content_hash all change while page_versions records NULL source_path.
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw(
          'UPDATE pages SET slug = $2, source_path = $2, content_hash = $3 WHERE id = $1',
          [classicRenPage.id, classicNewKey, sha(`classic-ren-v2-${tag}`)],
        );
        await engine.executeRaw('UPDATE page_versions SET source_path = NULL WHERE page_id = $1', [classicRenPage.id]);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        const classicRenSnap = await engine.readPageSnapshot(classicNewKey, { sourceId: classicRenSrc, includeDeleted: true });
        const classicRenPurged = await callOp('delete_page', classicRenSrc, {
          slug: classicNewKey,
          purge: true,
          request_id: randomUUID(),
          expected_revision: classicRenSnap!.revision,
        });
        expect(classicRenPurged.status).toBe('purged');
        expect(existsSync(join(storageDir, classicOldKey))).toBe(true);
        expect(readFileSync(join(storageDir, classicOldKey))).toEqual(unrelatedClassicBytes);
        expect(classicRenPurged.purge.blobs_deleted).toBe(0);
        expect(new Set(classicRenPurged.purge.blobs_remaining)).toEqual(new Set([classicOldKey, classicNewKey]));
        expect(classicRenPurged.receipt?.completion).toBe('incomplete');
        expect(classicRenPurged.receipt?.exit_code).toBe(75);

        // 8. A hand-written Markdown page with type='image' (page_kind='markdown', .md source_path) must not falsely
        // add its .md path to repo_blobs on purge.
        const mdTypeImgSlug = `notes/md-type-image-${tag}`;
        const { sourceId: mdTypeImgSrc } = await setupManagedSource({
          [`${mdTypeImgSlug}.md`]: '---\ntype: image\ntitle: Hand Written Gallery Note\n---\n# Gallery\n',
        });
        expect((await performManagedSync(engine, { sourceId: mdTypeImgSrc, noPull: true })).status).toBe('first_sync');
        const mdTypeImgSnap = await engine.readPageSnapshot(mdTypeImgSlug, { sourceId: mdTypeImgSrc, includeDeleted: true });
        const mdTypeImgPurged = await callOp('delete_page', mdTypeImgSrc, {
          slug: mdTypeImgSlug,
          purge: true,
          request_id: randomUUID(),
          expected_revision: mdTypeImgSnap!.revision,
        });
        expect(mdTypeImgPurged.status).toBe('purged');
        expect(mdTypeImgPurged.purge.blobs_remaining).toEqual([]);
      }), 240_000);

    test('refused photo move holds only the photo while other files sync, surfaces in sources status, clears on move-back and rule change + retry-held, and never widens access', () =>
      withEnv(env(), async () => {
        const tag = randomUUID().slice(0, 6);
        const bobAccess = { identity: ['member:bob-example'], restricted: true, hidePrivate: true, privateReadableSources: [] as string[], satisfiedRuleIds: [] as string[], owner: false, ownerReadsRestricted: false, lineage: false };
        const aliceAccess = { identity: ['member:alice-example'], restricted: true, hidePrivate: true, privateReadableSources: [] as string[], satisfiedRuleIds: [] as string[], owner: false, ownerReadsRestricted: false, lineage: false };

        // 1. Move-back lifecycle + multi-file same commit + later commit + sources status + remote read isolation.
        const oldPath1 = `partners/alice-example/photo-back-${tag}.png`;
        const newPath1 = `family/photo-back-${tag}.png`;
        const planSlug1 = `notes/plan-back-${tag}`;
        const laterSlug1 = `notes/later-back-${tag}`;
        const { sourceId: src1, root: root1 } = await setupManagedSource({
          [oldPath1]: pngWithTag(`move-back-${tag}`),
        });
        await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING', [src1]);
        await engine.executeRaw(
          "INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, 'alice-only', 'partners/alice-example/', ARRAY['member:alice-example']::text[], 1)",
          [src1],
        );
        expect((await performManagedSync(engine, { sourceId: src1, noPull: true })).status).toBe('first_sync');
        const origPage1 = (await engine.getPage(oldPath1, { sourceId: src1 }))!;
        const pdf1 = join(home, `hold-back-${tag}.pdf`);
        writeFileSync(pdf1, Buffer.from(`hold-back-secret-${tag}`));
        const attPath1 = String((await callOp('file_upload', src1, { path: pdf1, page_slug: oldPath1 })).storage_path);
        await engine.putRawData(oldPath1, 'image-meta', { secret: `hold-back-raw-${tag}` }, { sourceId: src1 });
        const alice1 = { ...aliceAccess, satisfiedRuleIds: [`${src1}:alice-only`] };

        // Commit 2: move restricted photo out AND add notes/plan in the SAME commit (family/ sorts before notes/).
        mkdirSync(join(root1, 'family'), { recursive: true });
        git(root1, 'mv', oldPath1, newPath1);
        writeRepoFile(root1, `${planSlug1}.md`, '---\ntype: note\ntitle: Plan Back\n---\n# Plan Back\n');
        commit(root1, 'move photo out + add plan');
        const syncMove1 = await performManagedSync(engine, { sourceId: src1, noPull: true });
        expect(syncMove1.status).toBe('synced');
        expect(await engine.getPage(planSlug1, { sourceId: src1 })).not.toBeNull();
        expect(await engine.getPage(oldPath1, { sourceId: src1 })).not.toBeNull();
        expect(await engine.getPage(newPath1, { sourceId: src1 })).toBeNull();

        // sources status names the held photo and plain-English reason.
        const status1 = (await readGitHoldStatuses(engine, [src1])).get(src1)!;
        expect(status1.count).toBe(1);
        const statusJson1 = gitHoldStatusJson(src1, status1, { mode: 'summary' });
        expect(statusJson1.items[0]).toMatchObject({ path: newPath1, code: 'page_write_failed' });
        expect(statusJson1.items[0]!.message).toContain('restricted folder policy');
        expect(gitHoldStatusLines(src1, status1).join('\n')).toContain(newPath1);

        // Unauthorized remote Bob cannot see the held photo, its attachment, or its raw_data; Alice still can.
        expect(await withCallerAccess(bobAccess, () => callOp('file_list', src1, { slug: oldPath1 }, true))).toEqual([]);
        expect(await withCallerAccess(bobAccess, () => callOp('file_list', src1, { slug: newPath1 }, true))).toEqual([]);
        await expect(withCallerAccess(bobAccess, () => callOp('file_url', src1, { storage_path: attPath1 }, true))).rejects.toThrow(/File not found/);
        expect(await withCallerAccess(bobAccess, () => callOp('get_raw_data', src1, { slug: oldPath1 }, true))).toEqual([]);
        expect(await withCallerAccess(bobAccess, () => callOp('get_raw_data', src1, { slug: newPath1 }, true))).toEqual([]);
        expect((await withCallerAccess(alice1, () => callOp('file_url', src1, { storage_path: attPath1 }, true))).storage_path).toBe(attPath1);
        expect(await withCallerAccess(alice1, () => callOp('get_raw_data', src1, { slug: oldPath1 }, true))).toHaveLength(1);

        // Commit 3: later sync with another file works cleanly while the photo stays held.
        writeRepoFile(root1, `${laterSlug1}.md`, '---\ntype: note\ntitle: Later Back\n---\n# Later Back\n');
        commit(root1, 'add later note');
        expect((await performManagedSync(engine, { sourceId: src1, noPull: true })).status).toBe('synced');
        expect(await engine.getPage(laterSlug1, { sourceId: src1 })).not.toBeNull();
        expect((await readGitSourceHolds(engine, { sourceIds: [src1] }))[0]?.count).toBe(1);

        // Commit 4: moving the photo back clears the hold without deleting the page or dropping access/attachments/raw_data.
        git(root1, 'mv', newPath1, oldPath1);
        commit(root1, 'move photo back under restricted folder');
        expect((await performManagedSync(engine, { sourceId: src1, noPull: true })).status).toBe('synced');
        expect((await readGitSourceHolds(engine, { sourceIds: [src1] }))[0]?.holds ?? []).toEqual([]);
        const pageBack1 = (await engine.getPage(oldPath1, { sourceId: src1 }))!;
        expect(Number(pageBack1.id)).toBe(Number(origPage1.id));
        expect(await withCallerAccess(bobAccess, () => callOp('file_list', src1, { slug: oldPath1 }, true))).toEqual([]);
        await expect(withCallerAccess(bobAccess, () => callOp('file_url', src1, { storage_path: attPath1 }, true))).rejects.toThrow(/File not found/);
        expect(await withCallerAccess(bobAccess, () => callOp('get_raw_data', src1, { slug: oldPath1 }, true))).toEqual([]);
        expect((await withCallerAccess(alice1, () => callOp('file_url', src1, { storage_path: attPath1 }, true))).storage_path).toBe(attPath1);

        // 2. Access rule change + gbrain sources retry-held clears the hold and completes the rename in place.
        const oldPath2 = `partners/alice-example/photo-rule-${tag}.png`;
        const newPath2 = `family/photo-rule-${tag}.png`;
        const planSlug2 = `notes/plan-rule-${tag}`;
        const { sourceId: src2, root: root2 } = await setupManagedSource({
          [oldPath2]: pngWithTag(`move-rule-${tag}`),
        });
        await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING', [src2]);
        await engine.executeRaw(
          "INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, 'alice-only', 'partners/alice-example/', ARRAY['member:alice-example']::text[], 1)",
          [src2],
        );
        expect((await performManagedSync(engine, { sourceId: src2, noPull: true })).status).toBe('first_sync');
        const origPage2 = (await engine.getPage(oldPath2, { sourceId: src2 }))!;
        const pdf2 = join(home, `hold-rule-${tag}.pdf`);
        writeFileSync(pdf2, Buffer.from(`hold-rule-secret-${tag}`));
        const attPath2 = String((await callOp('file_upload', src2, { path: pdf2, page_slug: oldPath2 })).storage_path);
        await engine.putRawData(oldPath2, 'image-meta', { secret: `hold-rule-raw-${tag}` }, { sourceId: src2 });
        mkdirSync(join(root2, 'family'), { recursive: true });
        git(root2, 'mv', oldPath2, newPath2);
        writeRepoFile(root2, `${planSlug2}.md`, '---\ntype: note\ntitle: Plan Rule\n---\n# Plan Rule\n');
        commit(root2, 'move photo out + add plan');
        expect((await performManagedSync(engine, { sourceId: src2, noPull: true })).status).toBe('synced');
        expect(await engine.getPage(planSlug2, { sourceId: src2 })).not.toBeNull();
        expect((await readGitSourceHolds(engine, { sourceIds: [src2] }))[0]?.holds[0]).toMatchObject({
          path: newPath2,
          code: 'page_write_failed',
          meta: { write_failure: { origin: 'image_rename_folder_access' } },
        });
        await engine.executeRaw("DELETE FROM access_rules WHERE source_id = $1 AND rule_id = 'alice-only'", [src2]);
        await restampSource(engine, src2);
        const retryRec2 = await retryHeld(engine, src2);
        expect(retryRec2.scheduled).toBe(1);
        expect((await performManagedSync(engine, { sourceId: src2, noPull: true })).status).toBe('synced');
        expect((await readGitSourceHolds(engine, { sourceIds: [src2] }))[0]?.holds ?? []).toEqual([]);
        const movedPage2 = (await engine.getPage(newPath2, { sourceId: src2 }))!;
        expect(Number(movedPage2.id)).toBe(Number(origPage2.id));
        expect(await engine.getPage(oldPath2, { sourceId: src2 })).toBeNull();
        expect((await callOp('file_url', src2, { storage_path: attPath2 })).storage_path).toBe(attPath2);
        expect(await engine.getRawData(newPath2, undefined, { sourceId: src2 })).toHaveLength(1);

        // 3. Red-team security: editing, re-moving, or updating the original restricted page while held NEVER creates an unrestricted public page.
        const oldPath3 = `partners/alice-example/photo-sec-${tag}.png`;
        const heldPath3 = `family/photo-sec-${tag}.png`;
        const movedAgain3 = `public/photo-sec-${tag}.png`;
        const { sourceId: src3, root: root3 } = await setupManagedSource({
          [oldPath3]: pngWithTag(`move-sec-v1-${tag}`),
        });
        await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING', [src3]);
        await engine.executeRaw(
          "INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, 'alice-only', 'partners/alice-example/', ARRAY['member:alice-example']::text[], 1)",
          [src3],
        );
        expect((await performManagedSync(engine, { sourceId: src3, noPull: true })).status).toBe('first_sync');
        mkdirSync(join(root3, 'family'), { recursive: true });
        git(root3, 'mv', oldPath3, heldPath3);
        commit(root3, 'move restricted photo out');
        expect((await performManagedSync(engine, { sourceId: src3, noPull: true })).status).toBe('synced');
        expect(await engine.getPage(heldPath3, { sourceId: src3 })).toBeNull();

        // 3a. Editing held destination pixels keeps it held under rename_from, never importing as a new public page.
        writeRepoFile(root3, heldPath3, pngWithTag(`move-sec-v2-${tag}`));
        commit(root3, 'edit held photo bytes');
        expect((await performManagedSync(engine, { sourceId: src3, noPull: true })).status).toBe('synced');
        expect(await engine.getPage(heldPath3, { sourceId: src3 })).toBeNull();
        expect((await readGitSourceHolds(engine, { sourceIds: [src3] }))[0]?.holds[0]).toMatchObject({
          path: heldPath3,
          code: 'page_write_failed',
          meta: { write_failure: { origin: 'image_rename_folder_access' } },
        });

        // 3b. Re-moving the held photo to public/ carries rename_from and stays refused/held.
        mkdirSync(join(root3, 'public'), { recursive: true });
        git(root3, 'mv', heldPath3, movedAgain3);
        commit(root3, 're-move held photo to public');
        expect((await performManagedSync(engine, { sourceId: src3, noPull: true })).status).toBe('synced');
        expect(await engine.getPage(heldPath3, { sourceId: src3 })).toBeNull();
        expect(await engine.getPage(movedAgain3, { sourceId: src3 })).toBeNull();
        const holds3b = (await readGitSourceHolds(engine, { sourceIds: [src3] }))[0]?.holds ?? [];
        expect(holds3b.map(h => h.path)).toEqual([movedAgain3]);
        expect(holds3b[0]).toMatchObject({ code: 'page_write_failed', meta: { write_failure: { origin: 'image_rename_folder_access' } } });

        // 3c. Updating the original restricted page in the DB (bumping knowledge_revision) while held must hit rename_held, NOT create a public page.
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw(
          "UPDATE pages SET title = 'Updated Restricted', knowledge_revision = gen_random_uuid() WHERE source_id = $1 AND slug = $2",
          [src3, oldPath3],
        );
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        await retryHeld(engine, src3);
        await performManagedSync(engine, { sourceId: src3, noPull: true });
        expect(await engine.getPage(movedAgain3, { sourceId: src3 })).toBeNull();
        expect((await readGitSourceHolds(engine, { sourceIds: [src3] }))[0]?.holds[0]).toMatchObject({
          path: movedAgain3,
          code: 'rename_held',
          meta: { reason: 'rename_source_changed' },
        });
        expect(await withCallerAccess(bobAccess, () => callOp('list_pages', src3, {}, true))).toEqual([]);

        // 4. sync.holds=fail still blocks instead of holding.
        const oldPath4 = `partners/alice-example/photo-fail-${tag}.png`;
        const newPath4 = `family/photo-fail-${tag}.png`;
        const { sourceId: src4, root: root4 } = await setupManagedSource({
          [oldPath4]: pngWithTag(`move-fail-${tag}`),
        });
        await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING', [src4]);
        await engine.executeRaw(
          "INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, 'alice-only', 'partners/alice-example/', ARRAY['member:alice-example']::text[], 1)",
          [src4],
        );
        expect((await performManagedSync(engine, { sourceId: src4, noPull: true })).status).toBe('first_sync');
        await engine.setConfig('sync.holds', 'fail');
        try {
          mkdirSync(join(root4, 'family'), { recursive: true });
          git(root4, 'mv', oldPath4, newPath4);
          commit(root4, 'move restricted photo with sync.holds=fail');
          const failSync = await performManagedSync(engine, { sourceId: src4, noPull: true });
          expect(failSync.status).toBe('blocked_by_failures');
          expect((await readGitSourceHolds(engine, { sourceIds: [src4] }))[0]?.holds ?? []).toEqual([]);
        } finally {
          await engine.setConfig('sync.holds', 'hold');
        }
      }), 240_000);

    test('#13899: empty, oversize, and undecodable images hold only the broken image while other files sync, replaced images import, decode timeout holds after 3 tries, and provider outages still block', () =>
      withEnv(env(), async () => {
        const tag = randomUUID().slice(0, 6);

        // 1. Empty PNG, corrupt HEIC, and oversize (>20MB, <=24MB) PNG committed alongside a note (weekly/ sorts after photos/).
        const emptyPath = `photos/empty-${tag}.png`;
        const corruptPath = `photos/corrupt-${tag}.heic`;
        const bigPath = `photos/oversize-${tag}.png`;
        const planSlug = `weekly/plan-${tag}`;
        const laterSlug = `weekly/later-${tag}`;
        const { sourceId: src1, root: root1 } = await setupManagedSource({ 'README.md': '# Seed\n' });
        expect((await performManagedSync(engine, { sourceId: src1, noPull: true })).status).toBe('first_sync');
        writeRepoFile(root1, emptyPath, Buffer.alloc(0));
        writeRepoFile(root1, corruptPath, Buffer.from('not-a-valid-heic-payload'));
        writeRepoFile(root1, bigPath, Buffer.alloc(20 * 1024 * 1024 + 1));
        writeRepoFile(root1, `${planSlug}.md`, '---\ntype: note\ntitle: Weekly Plan\n---\n# Weekly Plan\n');
        commit(root1, 'add broken images + weekly plan');
        const brokenSync = await performManagedSync(engine, { sourceId: src1, noPull: true });
        expect(brokenSync.status).toBe('synced');
        expect(await engine.getPage(planSlug, { sourceId: src1 })).not.toBeNull();
        expect(await engine.getPage(emptyPath, { sourceId: src1 })).toBeNull();
        expect(await engine.getPage(corruptPath, { sourceId: src1 })).toBeNull();
        expect(await engine.getPage(bigPath, { sourceId: src1 })).toBeNull();

        // sources status names all three held images with plain-English reasons.
        const status1 = (await readGitHoldStatuses(engine, [src1])).get(src1)!;
        expect(status1.count).toBe(3);
        const byPath = new Map(((await readGitSourceHolds(engine, { sourceIds: [src1] }))[0]?.holds ?? []).map(h => [h.path, h]));
        expect(byPath.get(emptyPath)).toMatchObject({ code: 'page_write_failed', meta: { write_failure: { origin: 'image_empty' } } });
        expect(byPath.get(emptyPath)!.message).toContain('empty image');
        expect(byPath.get(corruptPath)).toMatchObject({ code: 'page_write_failed', meta: { write_failure: { origin: 'image_decode_failed' } } });
        expect(byPath.get(corruptPath)!.message).toContain('Decode failed');
        expect(byPath.get(bigPath)).toMatchObject({ code: 'page_write_failed', meta: { write_failure: { origin: 'image_too_large' } } });
        expect(byPath.get(bigPath)!.message).toContain('Image too large');
        const statusText = gitHoldStatusLines(src1, status1).join('\n');
        expect(statusText).toContain(emptyPath);
        expect(statusText).toContain(corruptPath);
        expect(statusText).toContain(bigPath);

        // Later commit with another note syncs cleanly while the broken images stay held.
        writeRepoFile(root1, `${laterSlug}.md`, '---\ntype: note\ntitle: Later Note\n---\n# Later Note\n');
        commit(root1, 'add later weekly note');
        expect((await performManagedSync(engine, { sourceId: src1, noPull: true })).status).toBe('synced');
        expect(await engine.getPage(laterSlug, { sourceId: src1 })).not.toBeNull();

        // Replacing the empty image with a valid PNG imports it on the next sync and clears only its hold.
        writeRepoFile(root1, emptyPath, pngWithTag(`replaced-empty-${tag}`));
        commit(root1, 'replace empty image with valid png');
        expect((await performManagedSync(engine, { sourceId: src1, noPull: true })).status).toBe('synced');
        expect(await engine.getPage(emptyPath, { sourceId: src1 })).not.toBeNull();
        const remainingPaths = ((await readGitSourceHolds(engine, { sourceIds: [src1] }))[0]?.holds ?? []).map(h => h.path).sort();
        expect(remainingPaths).toEqual([corruptPath, bigPath].sort());

        // 2. Decode timeout: retries transiently on tries 1 & 2, then holds page_write_failed on try 3 so the source unblocks.
        const slowPath = `photos/slow-${tag}.heic`;
        const afterTimeoutSlug = `weekly/after-timeout-${tag}`;
        const { sourceId: src2, root: root2 } = await setupManagedSource({ 'README.md': '# Seed\n' });
        expect((await performManagedSync(engine, { sourceId: src2, noPull: true })).status).toBe('first_sync');
        writeRepoFile(root2, slowPath, pngWithTag(`slow-heic-${tag}`));
        writeRepoFile(root2, `${afterTimeoutSlug}.md`, '---\ntype: note\ntitle: After Timeout\n---\n# After Timeout\n');
        commit(root2, 'add slow-decoding image + note');
        installFaultHook(async (point, detail) => {
          if (point !== 'consumer:preparing' || detail.operation !== 'submit_job' || !detail.requestId) return;
          const [row] = await engine.executeRaw<{ slug: string }>('SELECT slug FROM persistence_requests WHERE request_id = $1::uuid', [detail.requestId]);
          if (row?.slug !== slowPath) return;
          const err = opError('invalid_params', `Decode failed for ${slowPath}: HEIC/AVIF decode exceeded the 15000ms subprocess timeout and was terminated.`, 'Re-export as PNG or JPEG.');
          err.syncRefusal = { origin: 'image_decode_timeout' };
          throw err;
        });
        const t1 = await performManagedSync(engine, { sourceId: src2, noPull: true });
        const t2 = await performManagedSync(engine, { sourceId: src2, noPull: true });
        expect([t1.status, t2.status]).toEqual(['blocked_by_failures', 'blocked_by_failures']);
        expect((await readGitSourceHolds(engine, { sourceIds: [src2] }))[0]?.holds ?? []).toEqual([]);
        expect(await engine.getPage(afterTimeoutSlug, { sourceId: src2 })).toBeNull();
        const t3 = await performManagedSync(engine, { sourceId: src2, noPull: true });
        installFaultHook(undefined);
        expect(t3.status).toBe('synced');
        expect(await engine.getPage(afterTimeoutSlug, { sourceId: src2 })).not.toBeNull();
        const slowHold = (await readGitSourceHolds(engine, { sourceIds: [src2] }))[0]?.holds[0];
        expect(slowHold).toMatchObject({
          path: slowPath,
          code: 'page_write_failed',
          meta: { write_failure: { origin: 'image_decode_timeout', attempts: 3 } },
        });
        expect(slowHold!.message).toContain('timed out');

        // 3. Provider outage (embedMultimodal failure) must stay source-blocking rather than silently holding valid images.
        const validOutagePath = `photos/outage-${tag}.png`;
        const { sourceId: src3, root: root3 } = await setupManagedSource({ 'README.md': '# Seed\n' });
        expect((await performManagedSync(engine, { sourceId: src3, noPull: true })).status).toBe('first_sync');
        writeRepoFile(root3, validOutagePath, pngWithTag(`outage-${tag}`));
        commit(root3, 'add valid image during provider outage');
        const savedFetch = globalThis.fetch;
        globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
          if (String(url).includes('voyageai.com')) return new Response('service unavailable', { status: 503 });
          return savedFetch(url as string, init);
        }) as unknown as typeof fetch;
        try {
          const out1 = await performManagedSync(engine, { sourceId: src3, noPull: true });
          const out2 = await performManagedSync(engine, { sourceId: src3, noPull: true });
          const out3 = await performManagedSync(engine, { sourceId: src3, noPull: true });
          expect([out1.status, out2.status, out3.status]).toEqual(['blocked_by_failures', 'blocked_by_failures', 'blocked_by_failures']);
          expect((await readGitSourceHolds(engine, { sourceIds: [src3] }))[0]?.holds ?? []).toEqual([]);
        } finally {
          globalThis.fetch = savedFetch;
        }

        // 4. pageMovedSinceAdmission detects renamed source page movement (revision_conflict -> concurrent_write hold instead of blocking).
        const mvOld = `photos/mv-adm-old-${tag}.png`;
        const mvNew = `photos/mv-adm-new-${tag}.png`;
        const { sourceId: src4 } = await setupManagedSource({ [mvOld]: pngWithTag(`mv-adm-${tag}`) });
        expect((await performManagedSync(engine, { sourceId: src4, noPull: true })).status).toBe('first_sync');
        const mvSnap = (await engine.readPageSnapshot(mvOld, { sourceId: src4, includeDeleted: true }))!;
        const moved = await pageMovedSinceAdmission(
          engine,
          src4,
          { slug: mvNew, pageId: null, intent: { expected_revision: null, renameFrom: { sourcePath: mvOld, slug: mvOld, pageId: mvSnap.page.id, revision: randomUUID() } } },
          { state: 'conflict', error_code: 'revision_conflict' },
        );
        expect(moved).toEqual({ revision: mvSnap.revision, slug: mvOld });
      }), 240_000);

    test('working-tree held restricted photo keeps rename_from across DB edits, repeated syncs, and retry-held without exposing the photo', () =>
      withEnv(env(), async () => {
        const tag = randomUUID().slice(0, 6);
        const oldPath = `partners/alice-example/wt-photo-${tag}.png`;
        const newPath = `family/wt-photo-${tag}.png`;
        const { sourceId, root } = await setupManagedSource({
          [oldPath]: pngWithTag(`wt-sec-${tag}`),
          'README.md': '# Seed\n',
        });
        await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING', [sourceId]);
        await engine.executeRaw(
          "INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, 'alice-only', 'partners/alice-example/', ARRAY['member:alice-example']::text[], 1)",
          [sourceId],
        );
        expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('first_sync');

        await engine.setConfig('sync.include_working_tree', 'true');
        await engine.setConfig('sync.write_through', 'false');
        try {
          mkdirSync(join(root, 'family'), { recursive: true });
          git(root, 'mv', oldPath, newPath);

          // Initial working-tree sync refuses the move and holds the image with working_hash and rename_from.
          const firstHeld = await performManagedSync(engine, { sourceId, noPull: true });
          expect(firstHeld.status).toBe('synced');
          const held1 = (await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds[0];
          expect(held1).toMatchObject({
            path: newPath,
            code: 'page_write_failed',
            meta: { working: true, rename_from: { slug: oldPath }, write_failure: { origin: 'image_rename_folder_access' } },
          });
          expect(typeof held1?.meta.working_hash).toBe('string');

          // Database-only edit advances the original page's knowledge_revision while the move is held.
          await callOp('add_tag', sourceId, { slug: oldPath, tag: 'reviewed' }, false);
          await retryHeld(engine, sourceId);

          // 5 consecutive syncs must keep the hold as rename_held with working_hash and rename_from — never settle_mismatch!
          for (let i = 0; i < 5; i++) {
            await performManagedSync(engine, { sourceId, noPull: true });
          }
          const heldAfter5 = (await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? [];
          expect(heldAfter5).toHaveLength(1);
          expect(heldAfter5[0]).toMatchObject({
            path: newPath,
            code: 'rename_held',
            meta: { working: true, rename_from: { slug: oldPath } },
          });
          expect(typeof heldAfter5[0]!.meta.working_hash).toBe('string');
          expect(gitHoldFix(heldAfter5[0]!).argv).toEqual(['gbrain', 'sources', 'retry-held', sourceId]);
          expect(await engine.getPage(newPath, { sourceId, includeDeleted: true })).toBeNull();

          // Documented retry-held + sync must STILL never publish the photo as a new unrestricted page.
          await retryHeld(engine, sourceId);
          await performManagedSync(engine, { sourceId, noPull: true });
          expect(await engine.getPage(newPath, { sourceId, includeDeleted: true })).toBeNull();
          const bobAccess = { identity: ['member:bob-example'], restricted: true, hidePrivate: true, privateReadableSources: [] as string[], satisfiedRuleIds: [] as string[], owner: false, ownerReadsRestricted: false, lineage: false };
          expect(await withCallerAccess(bobAccess, () => callOp('list_pages', sourceId, {}, true))).toEqual([]);
          const bobFiles = await withCallerAccess(bobAccess, () => callOp('file_list', sourceId, {}, true)) as Array<{ page_slug?: string; storage_path?: string }>;
          expect(bobFiles.filter(f => (f.page_slug ?? '').includes(tag) || (f.storage_path ?? '').includes(tag))).toEqual([]);
          expect(await withCallerAccess(bobAccess, () => callOp('file_list', sourceId, { slug: newPath }, true))).toEqual([]);
          expect(await withCallerAccess(bobAccess, () => callOp('file_list', sourceId, { slug: oldPath }, true))).toEqual([]);
          let bobErr: unknown = null;
          try { await withCallerAccess(bobAccess, () => callOp('get_page', sourceId, { slug: newPath }, true)); } catch (e) { bobErr = e; }
          expect(bobErr).not.toBeNull();

          // Defense-in-depth: overwriting a held rename with settle_mismatch (no rename_from in input) preserves rename_from.
          const existing = (await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]!.holds[0]!;
          await writeGitHold(engine, {
            source_id: existing.source_id,
            incarnation: existing.incarnation,
            path: existing.path,
            source_path: existing.source_path,
            slug: existing.slug,
            page_id: existing.page_id,
            code: 'settle_mismatch',
            message: 'synthetic settle_mismatch overwrite',
            upstream_version: existing.upstream_version,
            observed_at: new Date().toISOString(),
            run_id: null,
            mode: 'managed',
            meta: { recovery_version: existing.meta.recovery_version, working: true, working_hash: existing.meta.working_hash },
          });
          const afterOverwrite = (await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]!.holds[0]!;
          expect(afterOverwrite.meta.rename_from).toEqual(existing.meta.rename_from);

          // Non-settle_mismatch rewrite (e.g. explicitIdVeto dropping rename_from) must NOT resurrect stale rename_from.
          await writeGitHold(engine, {
            source_id: existing.source_id,
            incarnation: existing.incarnation,
            path: existing.path,
            source_path: existing.source_path,
            slug: existing.slug,
            page_id: existing.page_id,
            code: 'frontmatter_slug_conflict',
            message: 'different document replaced held path',
            upstream_version: existing.upstream_version,
            observed_at: new Date(Date.now() + 1000).toISOString(),
            run_id: null,
            mode: 'managed',
            meta: { recovery_version: existing.meta.recovery_version },
          });
          const afterVetoOverwrite = (await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]!.holds[0]!;
          expect(afterVetoOverwrite.meta.rename_from).toBeUndefined();
        } finally {
          await engine.setConfig('sync.include_working_tree', 'false');
          await engine.setConfig('sync.write_through', 'true');
        }
      }), 240_000);

    test('re-moving a held restricted photo from working tree or unstamped commit keeps it held and hidden, and explicitIdVeto drops rename_from cleanly', () =>
      withEnv(env(), async () => {
        const tag = randomUUID().slice(0, 6);
        const bobAccess = { identity: ['member:bob-example'], restricted: true, hidePrivate: true, privateReadableSources: [] as string[], satisfiedRuleIds: [] as string[], owner: false, ownerReadsRestricted: false, lineage: false };

        // T1 & T2: Working-tree held photo re-moved while still uncommitted (T1) or committed at a third path (T2).
        for (const mode of ['uncommitted', 'committed'] as const) {
          const a = `partners/alice-example/rmv-${mode}-${tag}.png`;
          const b = `family/rmv-${mode}-${tag}.png`;
          const c = `public/rmv-${mode}-${tag}.png`;
          const { sourceId, root } = await setupManagedSource({ [a]: pngWithTag(`rmv-${mode}-${tag}`), 'README.md': '# Seed\n' });
          await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING', [sourceId]);
          await engine.executeRaw(
            "INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, 'alice-only', 'partners/alice-example/', ARRAY['member:alice-example']::text[], 1)",
            [sourceId],
          );
          expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('first_sync');
          await engine.setConfig('sync.include_working_tree', 'true');
          try {
            mkdirSync(join(root, 'family'), { recursive: true });
            mkdirSync(join(root, 'public'), { recursive: true });
            git(root, 'mv', a, b);
            expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
            expect((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds.map(h => h.path)).toEqual([b]);

            git(root, 'mv', b, c);
            if (mode === 'committed') commit(root, `commit second move ${mode}`);
            const s2 = await performManagedSync(engine, { sourceId, noPull: true });
            expect(s2.status).toBe('synced');
            expect(await engine.getPage(c, { sourceId, includeDeleted: true })).toBeNull();
            expect(await engine.getPage(b, { sourceId, includeDeleted: true })).toBeNull();
            expect(await engine.getPage(a, { sourceId })).not.toBeNull();
            const holds = (await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? [];
            expect(holds.map(h => h.path)).toEqual([c]);
            expect(holds[0]).toMatchObject({
              path: c,
              code: 'page_write_failed',
              meta: { rename_from: { slug: a }, write_failure: { origin: 'image_rename_folder_access' } },
            });
            expect(await withCallerAccess(bobAccess, () => callOp('list_pages', sourceId, {}, true))).toEqual([]);
            expect(await withCallerAccess(bobAccess, () => callOp('file_list', sourceId, { slug: c }, true))).toEqual([]);
          } finally {
            await engine.setConfig('sync.include_working_tree', 'false');
          }
        }

        // T6: Committed mode where first move a -> b is held while another file's 503 prevents last_commit stamp, then b -> c is committed.
        const a6 = `partners/alice-example/rmv-t6-${tag}.png`;
        const b6 = `family/rmv-t6-${tag}.png`;
        const c6 = `public/rmv-t6-${tag}.png`;
        const blocker6 = `zzz/blocker-t6-${tag}.png`;
        const { sourceId: src6, root: root6 } = await setupManagedSource({ [a6]: pngWithTag(`rmv-t6-${tag}`), 'README.md': '# Seed\n' });
        await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING', [src6]);
        await engine.executeRaw(
          "INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, 'alice-only', 'partners/alice-example/', ARRAY['member:alice-example']::text[], 1)",
          [src6],
        );
        expect((await performManagedSync(engine, { sourceId: src6, noPull: true })).status).toBe('first_sync');
        mkdirSync(join(root6, 'family'), { recursive: true });
        mkdirSync(join(root6, 'public'), { recursive: true });
        mkdirSync(join(root6, 'zzz'), { recursive: true });
        git(root6, 'mv', a6, b6);
        writeRepoFile(root6, blocker6, pngWithTag(`blocker-t6-${tag}`));
        commit(root6, 'move restricted photo and add 503 blocker');
        const savedFetch = globalThis.fetch;
        globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
          if (String(url).includes('voyageai.com')) return new Response('service unavailable', { status: 503 });
          return savedFetch(url as string, init);
        }) as unknown as typeof fetch;
        try {
          const blocked = await performManagedSync(engine, { sourceId: src6, noPull: true });
          expect(blocked.status).toBe('blocked_by_failures');
          expect((await readGitSourceHolds(engine, { sourceIds: [src6] }))[0]?.holds.map(h => h.path)).toEqual([b6]);
        } finally {
          globalThis.fetch = savedFetch;
        }
        git(root6, 'mv', b6, c6);
        commit(root6, 'move held photo again before stamp');
        const afterT6 = await performManagedSync(engine, { sourceId: src6, noPull: true });
        expect(afterT6.status).toBe('synced');
        expect(await engine.getPage(c6, { sourceId: src6, includeDeleted: true })).toBeNull();
        expect(await engine.getPage(blocker6, { sourceId: src6 })).not.toBeNull();
        const holds6 = (await readGitSourceHolds(engine, { sourceIds: [src6] }))[0]?.holds ?? [];
        expect(holds6.map(h => h.path)).toEqual([c6]);
        expect(holds6[0]).toMatchObject({
          path: c6,
          code: 'page_write_failed',
          meta: { rename_from: { slug: a6 }, write_failure: { origin: 'image_rename_folder_access' } },
        });
        const bobPages6 = await withCallerAccess(bobAccess, () => callOp('list_pages', src6, {}, true)) as Array<{ slug: string }>;
        expect(bobPages6.map(p => p.slug)).toEqual([blocker6]);

        // explicitIdVeto regression guard (#6729 / p16/red-team#2): replacing a held Markdown rename destination with a
        // different frontmatter id drops rename_from instead of resurrecting it in writeGitHold.
        const mdOld = `notes/id-old-${tag}.md`;
        const mdNew = `notes/id-new-${tag}.md`;
        const { sourceId: srcMd, root: rootMd } = await setupManagedSource({
          [mdOld]: `---\nid: doc-old-${tag}\ntype: note\ntitle: Old Doc\n---\n# Old Doc\n`,
          'notes/occupied.md': '---\ntype: note\ntitle: Occupied\n---\n# Occupied\n',
        });
        expect((await performManagedSync(engine, { sourceId: srcMd, noPull: true })).status).toBe('first_sync');
        git(rootMd, 'mv', mdOld, mdNew);
        writeRepoFile(rootMd, mdNew, `---\nid: doc-old-${tag}\nslug: notes/occupied\ntype: note\ntitle: Old Doc\n---\n# Old Doc\n`);
        commit(rootMd, 'rename md with slug conflict');
        expect((await performManagedSync(engine, { sourceId: srcMd, noPull: true })).status).toBe('synced');
        const mdHold1 = ((await readGitSourceHolds(engine, { sourceIds: [srcMd] }))[0]?.holds ?? []).find(h => h.path === mdNew);
        expect(mdHold1?.meta.rename_from?.sourcePath).toBe(mdOld);

        // Replace mdNew with a different document (different frontmatter id) that still hits a slug conflict.
        writeRepoFile(rootMd, mdNew, `---\nid: doc-other-${tag}\nslug: notes/occupied\ntype: note\ntitle: Other Doc\n---\n# Other Doc\n`);
        commit(rootMd, 'replace held rename destination with different document id');
        expect((await performManagedSync(engine, { sourceId: srcMd, noPull: true })).status).toBe('synced');
        const mdHold2 = ((await readGitSourceHolds(engine, { sourceIds: [srcMd] }))[0]?.holds ?? []).find(h => h.path === mdNew);
        expect(mdHold2?.code).toBe('frontmatter_slug_conflict');
        expect(mdHold2?.meta.rename_from).toBeUndefined();
        expect(await engine.getPage(`notes/id-old-${tag}`, { sourceId: srcMd })).toBeNull();
      }), 240_000);

    test('plain filesystem mv re-moves of a held restricted photo in working-tree mode stay held and hidden across chains, twins, DB edits, dry-run, and move-back', () =>
      withEnv(env(), async () => {
        const tag = randomUUID().slice(0, 6);
        const bobAccess = { identity: ['member:bob-example'], restricted: true, hidePrivate: true, privateReadableSources: [] as string[], satisfiedRuleIds: [] as string[], owner: false, ownerReadsRestricted: false, lineage: false };

        for (const firstMove of ['plain', 'git-mv', 'committed'] as const) {
          const a = `partners/alice-example/fs-rmv-${firstMove}-${tag}.png`;
          const b = `family/fs-rmv-${firstMove}-${tag}.png`;
          const c = `public/fs-rmv-${firstMove}-${tag}.png`;
          const d = `public/fs-rmv-${firstMove}-chain-${tag}.png`;
          const { sourceId, root } = await setupManagedSource({ [a]: pngWithTag(`fs-rmv-${firstMove}-${tag}`), 'README.md': '# Seed\n' });
          await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING', [sourceId]);
          await engine.executeRaw(
            "INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, 'alice-only', 'partners/alice-example/', ARRAY['member:alice-example']::text[], 1)",
            [sourceId],
          );
          expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('first_sync');
          const origPage = await engine.getPage(a, { sourceId });
          expect(origPage).not.toBeNull();

          await engine.setConfig('sync.include_working_tree', 'true');
          await engine.setConfig('sync.write_through', 'false');
          try {
            mkdirSync(join(root, 'family'), { recursive: true });
            mkdirSync(join(root, 'public'), { recursive: true });
            if (firstMove === 'plain') {
              renameSync(join(root, a), join(root, b));
            } else {
              git(root, 'mv', a, b);
              if (firstMove === 'committed') commit(root, `commit first move ${firstMove}`);
            }
            expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
            expect((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds.map(h => h.path)).toEqual([b]);

            // Plain filesystem mv (untracked) to public/: must stay held and hidden, and dryRun must see renameFrom.
            renameSync(join(root, b), join(root, c));
            const dry = await discoverManagedSync(engine, { sourceId, noPull: true, dryRun: true });
            const dryC = dry.entries.find(e => e.path === c);
            expect(dryC?.renameFrom?.slug ?? dryC?.renameHeld?.slug).toBe(a);

            expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
            expect(await engine.getPage(c, { sourceId, includeDeleted: true })).toBeNull();
            expect(await engine.getPage(a, { sourceId })).not.toBeNull();
            const holdsC = (await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? [];
            const holdC = holdsC.find(h => h.path === c);
            expect(holdC).toMatchObject({
              path: c,
              code: 'page_write_failed',
              meta: { rename_from: { slug: a }, write_failure: { origin: 'image_rename_folder_access' } },
            });
            expect(await withCallerAccess(bobAccess, () => callOp('list_pages', sourceId, {}, true))).toEqual([]);
            expect(await withCallerAccess(bobAccess, () => callOp('file_list', sourceId, { slug: c }, true))).toEqual([]);

            // A follow-up sync must NOT soft-delete page a or publish c.
            expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
            expect(await engine.getPage(a, { sourceId })).not.toBeNull();
            expect(await engine.getPage(c, { sourceId, includeDeleted: true })).toBeNull();

            // Third plain filesystem mv c -> d + twin copy d -> d2: both must stay held and hidden.
            const d2 = `public/fs-rmv-${firstMove}-twin-${tag}.png`;
            renameSync(join(root, c), join(root, d));
            copyFileSync(join(root, d), join(root, d2));
            expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
            expect(await engine.getPage(d, { sourceId, includeDeleted: true })).toBeNull();
            expect(await engine.getPage(d2, { sourceId, includeDeleted: true })).toBeNull();
            expect(await withCallerAccess(bobAccess, () => callOp('list_pages', sourceId, {}, true))).toEqual([]);
            rmSync(join(root, d2));

            // DB edit on origin page while held, then plain mv d -> e: must become rename_held and stay hidden.
            const e = `public/fs-rmv-${firstMove}-edited-${tag}.png`;
            await callOp('add_tag', sourceId, { slug: a, tag: 'reviewed' }, false);
            renameSync(join(root, d), join(root, e));
            expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
            expect(await engine.getPage(e, { sourceId, includeDeleted: true })).toBeNull();
            const holdE = ((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? []).find(h => h.path === e);
            expect(holdE).toMatchObject({ path: e, code: 'rename_held', meta: { rename_from: { slug: a } } });
            expect(await withCallerAccess(bobAccess, () => callOp('list_pages', sourceId, {}, true))).toEqual([]);

            // Move back to original path a: clears hold and keeps original page identity & protection.
            renameSync(join(root, e), join(root, a));
            expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
            const afterBack = await engine.getPage(a, { sourceId });
            expect(afterBack?.id).toBe(origPage!.id);
            expect(await withCallerAccess(bobAccess, () => callOp('list_pages', sourceId, {}, true))).toEqual([]);
          } finally {
            await engine.setConfig('sync.include_working_tree', 'false');
            await engine.setConfig('sync.write_through', 'true');
          }
        }
      }), 240_000);

    test('held restricted photo stays held across edit-undo plain re-move, soft-deleted destination tombstone, and replacement file at held path', () =>
      withEnv(env(), async () => {
        const tag = randomUUID().slice(0, 6);
        const bobAccess = { identity: ['member:bob-example'], restricted: true, hidePrivate: true, privateReadableSources: [] as string[], satisfiedRuleIds: [] as string[], owner: false, ownerReadsRestricted: false, lineage: false };

        // 1. Edit held file in place -> sync -> undo back to original bytes + plain mv to public/ (byOrigin drained bug).
        {
          const a = `partners/alice-example/edit-undo-${tag}.png`;
          const b = `family/edit-undo-${tag}.png`;
          const c = `public/edit-undo-${tag}.png`;
          const origBytes = pngWithTag(`edit-undo-orig-${tag}`);
          const editedBytes = pngWithTag(`edit-undo-edited-${tag}`);
          const { sourceId, root } = await setupManagedSource({ [a]: origBytes, 'README.md': '# Seed\n' });
          await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING', [sourceId]);
          await engine.executeRaw(
            "INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, 'alice-only', 'partners/alice-example/', ARRAY['member:alice-example']::text[], 1)",
            [sourceId],
          );
          expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('first_sync');
          await engine.setConfig('sync.include_working_tree', 'true');
          try {
            mkdirSync(join(root, 'family'), { recursive: true });
            mkdirSync(join(root, 'public'), { recursive: true });
            renameSync(join(root, a), join(root, b));
            expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
            // Edit held destination in place and sync (updates hold working_hash to editedBytes).
            writeFileSync(join(root, b), editedBytes);
            expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
            // Undo edit back to original bytes and plain-mv to public/.
            writeFileSync(join(root, b), origBytes);
            renameSync(join(root, b), join(root, c));
            const dry = await discoverManagedSync(engine, { sourceId, noPull: true, dryRun: true });
            expect(dry.entries.find(e => e.path === c)?.renameFrom?.slug).toBe(a);
            expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
            expect(await engine.getPage(c, { sourceId, includeDeleted: true })).toBeNull();
            expect(await engine.getPage(a, { sourceId })).not.toBeNull();
            const holdC = ((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? []).find(h => h.path === c);
            expect(holdC).toMatchObject({ path: c, code: 'page_write_failed', meta: { rename_from: { slug: a }, write_failure: { origin: 'image_rename_folder_access' } } });
            expect(await withCallerAccess(bobAccess, () => callOp('list_pages', sourceId, {}, true))).toEqual([]);
            expect(await withCallerAccess(bobAccess, () => callOp('file_list', sourceId, { slug: c }, true))).toEqual([]);
          } finally {
            await engine.setConfig('sync.include_working_tree', 'false');
          }
        }

        // 2. Sequence A: destination slug has an existing soft-deleted tombstone (both working-tree plain mv and committed git mv).
        for (const mode of ['working', 'committed'] as const) {
          const a = `partners/alice-example/tomb-a-${mode}-${tag}.png`;
          const b = `family/tomb-b-${mode}-${tag}.png`;
          const c = `public/tomb-c-${mode}-${tag}.png`;
          const { sourceId, root } = await setupManagedSource({
            [a]: pngWithTag(`tomb-a-${mode}-${tag}`),
            [c]: pngWithTag(`tomb-old-c-${mode}-${tag}`),
            'README.md': '# Seed\n',
          });
          await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING', [sourceId]);
          await engine.executeRaw(
            "INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, 'alice-only', 'partners/alice-example/', ARRAY['member:alice-example']::text[], 1)",
            [sourceId],
          );
          expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('first_sync');
          // Soft-delete public/c.png so it remains as a deleted tombstone in pages.
          git(root, 'rm', c);
          commit(root, `delete public c ${mode}`);
          expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
          expect(await engine.getPage(c, { sourceId })).toBeNull();
          expect(await engine.getPage(c, { sourceId, includeDeleted: true })).not.toBeNull();

          if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'true');
          try {
            mkdirSync(join(root, 'family'), { recursive: true });
            mkdirSync(join(root, 'public'), { recursive: true });
            if (mode === 'working') {
              renameSync(join(root, a), join(root, b));
            } else {
              git(root, 'mv', a, b);
              commit(root, 'move a to b committed');
            }
            expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
            if (mode === 'working') {
              renameSync(join(root, b), join(root, c));
            } else {
              git(root, 'mv', b, c);
              commit(root, 'move b to soft-deleted c committed');
            }
            const dry = await discoverManagedSync(engine, { sourceId, noPull: true, dryRun: true });
            const dryC = dry.entries.find(e => e.path === c);
            expect(dryC?.renameHeld?.slug ?? dryC?.renameFrom?.slug).toBe(a);
            expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
            expect(await engine.getPage(c, { sourceId })).toBeNull();
            expect(await engine.getPage(a, { sourceId })).not.toBeNull();
            const holdC = ((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? []).find(h => h.path === c);
            expect(holdC).toMatchObject({ path: c, code: 'rename_held', meta: { rename_from: { slug: a } } });
            const pageA = await engine.getPage(a, { sourceId });
            expect(await withCallerAccess(bobAccess, () => callOp('list_pages', sourceId, {}, true))).toEqual([]);
            const bobFilesC = await withCallerAccess(bobAccess, () => callOp('file_list', sourceId, { slug: c }, true)) as Array<{ content_hash: string }>;
            expect(bobFilesC.map(f => f.content_hash)).not.toContain(pageA!.content_hash);
            // Follow-up sync must keep a live and c hidden.
            expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
            expect(await engine.getPage(a, { sourceId })).not.toBeNull();
            expect(await engine.getPage(c, { sourceId })).toBeNull();
          } finally {
            if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'false');
          }
        }

        // 3. Sequence B: mv b -> c AND put a different image at b (both working-tree and committed mode).
        for (const mode of ['working', 'committed'] as const) {
          const a = `partners/alice-example/repl-a-${mode}-${tag}.png`;
          const b = `family/repl-b-${mode}-${tag}.png`;
          const c = `public/repl-c-${mode}-${tag}.png`;
          const { sourceId, root } = await setupManagedSource({ [a]: pngWithTag(`repl-a-${mode}-${tag}`), 'README.md': '# Seed\n' });
          await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING', [sourceId]);
          await engine.executeRaw(
            "INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, 'alice-only', 'partners/alice-example/', ARRAY['member:alice-example']::text[], 1)",
            [sourceId],
          );
          expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('first_sync');
          if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'true');
          try {
            mkdirSync(join(root, 'family'), { recursive: true });
            mkdirSync(join(root, 'public'), { recursive: true });
            if (mode === 'working') {
              renameSync(join(root, a), join(root, b));
            } else {
              git(root, 'mv', a, b);
              commit(root, 'move a to b before replacement');
            }
            expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
            renameSync(join(root, b), join(root, c));
            writeFileSync(join(root, b), pngWithTag(`repl-decoy-${mode}-${tag}`));
            if (mode === 'committed') {
              git(root, 'add', '-A');
              commit(root, 'move b to c and place decoy at b');
            }
            const dry = await discoverManagedSync(engine, { sourceId, noPull: true, dryRun: true });
            expect(dry.entries.find(e => e.path === c)?.renameFrom?.slug).toBe(a);
            expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
            expect(await engine.getPage(c, { sourceId, includeDeleted: true })).toBeNull();
            expect(await engine.getPage(a, { sourceId })).not.toBeNull();
            const holdC = ((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? []).find(h => h.path === c);
            expect(holdC).toMatchObject({ path: c, code: 'page_write_failed', meta: { rename_from: { slug: a }, write_failure: { origin: 'image_rename_folder_access' } } });
            expect(await withCallerAccess(bobAccess, () => callOp('list_pages', sourceId, {}, true))).toEqual([]);
            expect(await withCallerAccess(bobAccess, () => callOp('file_list', sourceId, { slug: c }, true))).toEqual([]);
          } finally {
            if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'false');
          }
        }
      }), 240_000);

    test('held restricted photo stays hidden across origin replacement, older-version swap, decoy takeover on retry-held, deleted origin, and live destination overwrite', () =>
      withEnv({ ...env(), GBRAIN_EMBEDDING_MULTIMODAL: 'true', GBRAIN_EMBEDDING_IMAGE_OCR: 'false', VOYAGE_API_KEY: undefined }, async () => {
        const tag = randomUUID().slice(0, 6);
        const bobAccess = { identity: ['member:bob-example'], restricted: true, hidePrivate: true, privateReadableSources: [] as string[], satisfiedRuleIds: [] as string[], owner: false, ownerReadsRestricted: false, lineage: false };
        const addRule = async (sourceId: string) => {
          await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING', [sourceId]);
          await engine.executeRaw(
            "INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, 'alice-only', 'partners/alice-example/', ARRAY['member:alice-example']::text[], 1)",
            [sourceId],
          );
        };

        for (const mode of ['working', 'committed'] as const) {
          // B1 Repro 1: new file written at origin a while b is held, then mv b -> c.
          {
            const a = `partners/alice-example/b1r1-a-${mode}-${tag}.png`;
            const b = `public/b1r1-b-${mode}-${tag}.png`;
            const c = `public/b1r1-c-${mode}-${tag}.png`;
            const { sourceId, root } = await setupManagedSource({ [a]: pngWithTag(`b1r1-orig-${mode}-${tag}`), 'README.md': '# Seed\n' });
            await addRule(sourceId);
            expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('first_sync');
            if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'true');
            try {
              mkdirSync(join(root, 'public'), { recursive: true });
              if (mode === 'working') renameSync(join(root, a), join(root, b));
              else { git(root, 'mv', a, b); commit(root, 'b1r1 move a to b'); }
              expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
              writeFileSync(join(root, a), pngWithTag(`b1r1-new-a-${mode}-${tag}`));
              if (mode === 'committed') { git(root, 'add', '-A'); commit(root, 'b1r1 new image at a'); }
              expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
              renameSync(join(root, b), join(root, c));
              if (mode === 'committed') {
                writeFileSync(join(root, b), pngWithTag(`b1r1-decoy-b-${mode}-${tag}`));
                git(root, 'add', '-A');
                commit(root, 'b1r1 move b to c with decoy at b');
              }
              const dry = await discoverManagedSync(engine, { sourceId, noPull: true, dryRun: true });
              expect(dry.entries.find(e => e.path === c)?.renameHeld?.slug).toBe(a);
              expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
              expect(await engine.getPage(c, { sourceId, includeDeleted: true })).toBeNull();
              const holdC = ((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? []).find(h => h.path === c);
              expect(holdC).toMatchObject({ path: c, code: 'rename_held', meta: { rename_from: { slug: a } } });
              await expect(withCallerAccess(bobAccess, () => callOp('get_page', sourceId, { slug: c }, true))).rejects.toThrow(/Page not found/);
            } finally {
              if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'false');
            }
          }

          // B1 Repro 2: edit held b to v2, sync, then mv b -> c and restore v1 at b.
          {
            const a = `partners/alice-example/b1r2-a-${mode}-${tag}.png`;
            const b = `public/b1r2-b-${mode}-${tag}.png`;
            const c = `public/b1r2-c-${mode}-${tag}.png`;
            const v1 = pngWithTag(`b1r2-v1-${mode}-${tag}`);
            const v2 = pngWithTag(`b1r2-v2-edited-bytes-${mode}-${tag}`);
            const { sourceId, root } = await setupManagedSource({ [a]: v1, 'README.md': '# Seed\n' });
            await addRule(sourceId);
            expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('first_sync');
            if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'true');
            try {
              mkdirSync(join(root, 'public'), { recursive: true });
              if (mode === 'working') renameSync(join(root, a), join(root, b));
              else { git(root, 'mv', a, b); commit(root, 'b1r2 move a to b'); }
              expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
              writeFileSync(join(root, b), v2);
              if (mode === 'committed') { git(root, 'add', '-A'); commit(root, 'b1r2 edit b to v2'); }
              expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
              renameSync(join(root, b), join(root, c));
              writeFileSync(join(root, b), v1);
              if (mode === 'committed') { git(root, 'add', '-A'); commit(root, 'b1r2 move v2 to c and put v1 at b'); }
              const dry = await discoverManagedSync(engine, { sourceId, noPull: true, dryRun: true });
              const dryC = dry.entries.find(e => e.path === c);
              expect(dryC?.renameFrom?.slug ?? dryC?.renameHeld?.slug).toBe(a);
              expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
              expect(await engine.getPage(c, { sourceId, includeDeleted: true })).toBeNull();
              expect(await engine.getPage(b, { sourceId, includeDeleted: true })).toBeNull();
              await expect(withCallerAccess(bobAccess, () => callOp('get_page', sourceId, { slug: c }, true))).rejects.toThrow(/Page not found/);
              await expect(withCallerAccess(bobAccess, () => callOp('get_page', sourceId, { slug: b }, true))).rejects.toThrow(/Page not found/);
            } finally {
              if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'false');
            }
          }

          // B2 Trigger 2A (S4c): foreign attachment holds a -> y (inside restricted folder); mv y -> c + decoy at y; remove attachment + retry-held twice.
          {
            const a = `partners/alice-example/b2a-a-${mode}-${tag}.png`;
            const y = `partners/alice-example/b2a-y-${mode}-${tag}.png`;
            const c = `public/b2a-c-${mode}-${tag}.png`;
            const { sourceId, root } = await setupManagedSource({ [a]: pngWithTag(`b2a-orig-${mode}-${tag}`), 'README.md': '# Seed\n' });
            await addRule(sourceId);
            expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('first_sync');
            const otherSrc = `o${sourceId.slice(1)}`;
            await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
            try {
              await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}') ON CONFLICT (id) DO NOTHING", [otherSrc]);
            } finally {
              await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
            }
            const attPath = `b2a-att/${otherSrc}.pdf`;
            await engine.executeRaw(
              `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash, metadata)
               VALUES ($1, $2, NULL, 'secret.pdf', $3, 'h', '{"storage":"local"}'::jsonb)`,
              [otherSrc, a, attPath],
            );
            if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'true');
            try {
              mkdirSync(join(root, 'public'), { recursive: true });
              if (mode === 'working') renameSync(join(root, a), join(root, y));
              else { git(root, 'mv', a, y); commit(root, 'b2a move a to y'); }
              expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
              renameSync(join(root, y), join(root, c));
              writeFileSync(join(root, y), pngWithTag(`b2a-decoy-${mode}-${tag}`));
              if (mode === 'committed') { git(root, 'add', '-A'); commit(root, 'b2a move y to c and place decoy at y'); }
              expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
              await engine.executeRaw('DELETE FROM files WHERE storage_path=$1', [attPath]);
              await retryHeld(engine, sourceId);
              expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
              await retryHeld(engine, sourceId);
              expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
              expect(await engine.getPage(a, { sourceId })).not.toBeNull();
              expect(await engine.getPage(c, { sourceId, includeDeleted: true })).toBeNull();
              await expect(withCallerAccess(bobAccess, () => callOp('get_page', sourceId, { slug: c }, true))).rejects.toThrow(/Page not found/);
            } finally {
              await engine.executeRaw('DELETE FROM files WHERE storage_path=$1', [attPath]);
              if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'false');
            }
          }

          // B2 Trigger 2B (S11): soft-delete page a in DB while b is held, then retry-held + sync.
          {
            const a = `partners/alice-example/b2b-a-${mode}-${tag}.png`;
            const b = `public/b2b-b-${mode}-${tag}.png`;
            const { sourceId, root } = await setupManagedSource({ [a]: pngWithTag(`b2b-orig-${mode}-${tag}`), 'README.md': '# Seed\n' });
            await addRule(sourceId);
            expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('first_sync');
            if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'true');
            try {
              mkdirSync(join(root, 'public'), { recursive: true });
              if (mode === 'working') renameSync(join(root, a), join(root, b));
              else { git(root, 'mv', a, b); commit(root, 'b2b move a to b'); }
              expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
              await engine.transaction(tx => withCoordinatedWrite(tx, [sourceId], () => tx.softDeletePage(a, { sourceId }), TEST_WRITE_ATTRIBUTION));
              expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
              await retryHeld(engine, sourceId);
              expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
              expect(await engine.getPage(b, { sourceId, includeDeleted: true })).toBeNull();
              const holdB = ((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? []).find(h => h.path === b);
              expect(holdB).toMatchObject({ path: b, code: 'rename_held', meta: { rename_from: { slug: a } } });
              await expect(withCallerAccess(bobAccess, () => callOp('get_page', sourceId, { slug: b }, true))).rejects.toThrow(/Page not found/);
            } finally {
              if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'false');
            }
          }

          // B3: moving held b onto an already-live public image c must hold c without overwriting c or exposing a.
          {
            const a = `partners/alice-example/b3-a-${mode}-${tag}.png`;
            const b = `public/b3-b-${mode}-${tag}.png`;
            const c = `public/b3-c-${mode}-${tag}.png`;
            const secretBytes = pngWithTag(`b3-secret-${mode}-${tag}`);
            const publicBytes = pngWithTag(`b3-public-${mode}-${tag}`);
            const { sourceId, root } = await setupManagedSource({ [a]: secretBytes, [c]: publicBytes, 'README.md': '# Seed\n' });
            await addRule(sourceId);
            expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('first_sync');
            const origPageA = await engine.getPage(a, { sourceId });
            const origPageC = await engine.getPage(c, { sourceId });
            expect(origPageA).not.toBeNull();
            expect(origPageC).not.toBeNull();
            if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'true');
            try {
              if (mode === 'working') renameSync(join(root, a), join(root, b));
              else { git(root, 'mv', a, b); commit(root, 'b3 move a to b'); }
              expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
              renameSync(join(root, b), join(root, c));
              if (mode === 'committed') { git(root, 'add', '-A'); commit(root, 'b3 move b over live c'); }
              const dry = await discoverManagedSync(engine, { sourceId, noPull: true, dryRun: true });
              expect(dry.entries.find(e => e.path === c)?.renameHeld?.slug).toBe(a);
              expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
              const pageCAfter = await engine.getPage(c, { sourceId });
              expect(pageCAfter?.content_hash).toBe(origPageC!.content_hash);
              expect(pageCAfter?.content_hash).not.toBe(origPageA!.content_hash);
              expect(await engine.getPage(a, { sourceId })).not.toBeNull();
              const holdC = ((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? []).find(h => h.path === c);
              expect(holdC).toMatchObject({ path: c, code: 'rename_held', meta: { rename_from: { slug: a } } });
              const bobC = await withCallerAccess(bobAccess, () => callOp('get_page', sourceId, { slug: c }, true)) as { content_hash?: string } | null;
              expect(bobC?.content_hash).toBe(origPageC!.content_hash);
              // retry-held must keep c held and not overwrite live public c with the secret photo.
              await retryHeld(engine, sourceId);
              expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
              expect((await engine.getPage(c, { sourceId }))?.content_hash).toBe(origPageC!.content_hash);
              // Undoing everything (restoring c to its original public bytes and moving a back) clears c's hold.
              writeFileSync(join(root, a), secretBytes);
              writeFileSync(join(root, c), publicBytes);
              if (mode === 'committed') { git(root, 'add', '-A'); commit(root, 'b3 undo move and restore c'); }
              expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
              const holdsAfterUndo = (await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? [];
              expect(holdsAfterUndo.find(h => h.path === c)).toBeUndefined();
            } finally {
              if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'false');
            }
          }
        }
      }), 240_000);

    test('held restricted photo resists move-back decoy takeover (C1), cross-hold byte swap (B2), and DB-deleted destination re-move (B3)', () =>
      withEnv({ ...env(), GBRAIN_EMBEDDING_MULTIMODAL: 'true', GBRAIN_EMBEDDING_IMAGE_OCR: 'false', VOYAGE_API_KEY: undefined }, async () => {
        const tag = randomUUID().slice(0, 6);
        const bobAccess = { identity: ['member:bob-example'], restricted: true, hidePrivate: true, privateReadableSources: [] as string[], satisfiedRuleIds: [] as string[], owner: false, ownerReadsRestricted: false, lineage: false };
        const addRule = async (sourceId: string, ruleId: string, prefix: string, readers: string[]) => {
          await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING', [sourceId]);
          await engine.executeRaw(
            'INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, $2, $3, $4::text[], 1)',
            [sourceId, ruleId, prefix, readers],
          );
        };

        for (const mode of ['working', 'committed'] as const) {
          // C1: move held b back to a while placing an unrelated image at b; after clearing foreign attachment + retry-held, a must keep its visibility:private page and stay hidden.
          {
            const a = `private/c1-a-${mode}-${tag}.png`;
            const b = `public/c1-b-${mode}-${tag}.png`;
            const secretBytes = pngWithTag(`c1-secret-${mode}-${tag}`);
            const decoyBytes = pngWithTag(`c1-decoy-${mode}-${tag}`);
            const sourceId = `mc1${randomUUID().replace(/-/g, '').slice(0, 12)}`;
            const root = join(home, sourceId);
            mkdirSync(join(root, 'private'), { recursive: true });
            mkdirSync(join(root, 'public'), { recursive: true });
            git(root, 'init', '-q');
            writeFileSync(join(root, 'README.md'), '# Seed\n');
            writeFileSync(join(root, a), secretBytes);
            commit(root, 'c1 initial');
            await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
            try {
              await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [sourceId, root]);
              await importImageFile(engine, join(root, a), a, { sourceId, noEmbed: true });
              await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id=$1 AND slug=$2`, [sourceId, a]);
              await claimWorktree(engine, sourceId, root);
            } finally {
              await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
            }
            expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('first_sync');
            const origPageA = await engine.getPage(a, { sourceId });
            expect(origPageA).not.toBeNull();
            const otherSrc = `oc1${sourceId.slice(3)}`;
            await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
            try {
              await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}') ON CONFLICT (id) DO NOTHING", [otherSrc]);
            } finally {
              await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
            }
            const attPath = `c1-att/${otherSrc}.pdf`;
            await engine.executeRaw(
              `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash, metadata)
               VALUES ($1, $2, NULL, 'x.pdf', $3, 'h', '{"storage":"local"}'::jsonb)`,
              [otherSrc, a, attPath],
            );
            if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'true');
            try {
              if (mode === 'working') renameSync(join(root, a), join(root, b));
              else { git(root, 'mv', a, b); commit(root, 'c1 move a to b'); }
              expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
              // Move b back to a AND place decoy at b.
              renameSync(join(root, b), join(root, a));
              writeFileSync(join(root, b), decoyBytes);
              if (mode === 'committed') { git(root, 'add', '-A'); commit(root, 'c1 restore a and put decoy at b'); }
              expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
              await engine.executeRaw('DELETE FROM files WHERE storage_path=$1', [attPath]);
              await retryHeld(engine, sourceId);
              expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
              const pageAAfter = await engine.getPage(a, { sourceId });
              expect(pageAAfter?.id).toBe(origPageA!.id);
              expect(await engine.getPage(b, { sourceId, includeDeleted: true })).toBeNull();
              await expect(withCallerAccess(bobAccess, () => callOp('get_page', sourceId, { slug: a }, true))).rejects.toThrow(/Page not found/);
              await expect(withCallerAccess(bobAccess, () => callOp('get_page', sourceId, { slug: b }, true))).rejects.toThrow(/Page not found/);
            } finally {
              await engine.executeRaw('DELETE FROM files WHERE storage_path=$1', [attPath]);
              if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'false');
            }
          }

          // Cross-hold B2: independent held moves A->B (alice-only) and X->Y (bob-only, held by foreign attachment);
          // B disappears and Y receives A's bytes; X's blocker clears + retry-held; Bob must never read A's bytes at Y.
          {
            const a = `partners/alice-example/xh-a-${mode}-${tag}.png`;
            const b = `public/xh-b-${mode}-${tag}.png`;
            const x = `partners/bob-example/xh-x-${mode}-${tag}.png`;
            const y = `partners/bob-example/xh-y-${mode}-${tag}.png`;
            const aliceBytes = pngWithTag(`xh-alice-${mode}-${tag}`);
            const bobBytes = pngWithTag(`xh-bob-${mode}-${tag}`);
            const { sourceId, root } = await setupManagedSource({ [a]: aliceBytes, [x]: bobBytes, 'README.md': '# Seed\n' });
            await addRule(sourceId, 'alice-only', 'partners/alice-example/', ['member:alice-example']);
            await addRule(sourceId, 'bob-only', 'partners/bob-example/', ['member:bob-example']);
            expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('first_sync');
            const otherSrc = `oxh${sourceId.slice(3)}`;
            await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
            try {
              await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}') ON CONFLICT (id) DO NOTHING", [otherSrc]);
            } finally {
              await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
            }
            const attPath = `xh-att/${otherSrc}.pdf`;
            await engine.executeRaw(
              `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash, metadata)
               VALUES ($1, $2, NULL, 'x.pdf', $3, 'h', '{"storage":"local"}'::jsonb)`,
              [otherSrc, x, attPath],
            );
            if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'true');
            try {
              mkdirSync(join(root, 'public'), { recursive: true });
              if (mode === 'working') {
                renameSync(join(root, a), join(root, b));
                renameSync(join(root, x), join(root, y));
              } else {
                git(root, 'mv', a, b);
                git(root, 'mv', x, y);
                commit(root, 'xh hold both a->b and x->y');
              }
              expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
              // Remove B and put Alice's bytes at Y while clearing X's foreign attachment.
              renameSync(join(root, b), join(root, y));
              if (mode === 'committed') { git(root, 'add', '-A'); commit(root, 'xh move b onto y'); }
              await engine.executeRaw('DELETE FROM files WHERE storage_path=$1', [attPath]);
              const dry = await discoverManagedSync(engine, { sourceId, noPull: true, dryRun: true });
              expect(dry.entries.find(e => e.path === y)?.renameHeld?.slug).toBe(a);
              expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
              expect(await engine.getPage(y, { sourceId, includeDeleted: true })).toBeNull();
              const holdY = ((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? []).find(h => h.path === y);
              expect(holdY).toMatchObject({ path: y, code: 'rename_held', meta: { rename_from: { slug: a } } });
              await retryHeld(engine, sourceId);
              expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
              expect(await engine.getPage(y, { sourceId, includeDeleted: true })).toBeNull();
              await expect(withCallerAccess(bobAccess, () => callOp('get_page', sourceId, { slug: y }, true))).rejects.toThrow(/Page not found/);
            } finally {
              await engine.executeRaw('DELETE FROM files WHERE storage_path=$1', [attPath]);
              if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'false');
            }
          }

          // DB-deleted destination B3: mv A->B (held), mv B->C (live public C -> rename_held), DB soft-delete C + sync
          // (must retain rename_from=A on file_drift/tombstone_edited), then mv C->D (live public D -> must hold D).
          {
            const a = `partners/alice-example/dbd-a-${mode}-${tag}.png`;
            const b = `public/dbd-b-${mode}-${tag}.png`;
            const c = `public/dbd-c-${mode}-${tag}.png`;
            const d = `public/dbd-d-${mode}-${tag}.png`;
            const secretBytes = pngWithTag(`dbd-secret-${mode}-${tag}`);
            const cBytes = pngWithTag(`dbd-c-${mode}-${tag}`);
            const dBytes = pngWithTag(`dbd-d-${mode}-${tag}`);
            const { sourceId, root } = await setupManagedSource({ [a]: secretBytes, [c]: cBytes, [d]: dBytes, 'README.md': '# Seed\n' });
            await addRule(sourceId, 'alice-only', 'partners/alice-example/', ['member:alice-example']);
            expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('first_sync');
            const origPageD = await engine.getPage(d, { sourceId });
            expect(origPageD).not.toBeNull();
            if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'true');
            try {
              if (mode === 'working') renameSync(join(root, a), join(root, b));
              else { git(root, 'mv', a, b); commit(root, 'dbd move a to b'); }
              expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
              renameSync(join(root, b), join(root, c));
              if (mode === 'committed') { git(root, 'add', '-A'); commit(root, 'dbd move b over c'); }
              expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
              await engine.transaction(tx => withCoordinatedWrite(tx, [sourceId], () => tx.softDeletePage(c, { sourceId }), TEST_WRITE_ATTRIBUTION));
              expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
              const holdC = ((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? []).find(h => h.path === c);
              expect(holdC?.meta.rename_from?.slug).toBe(a);
              renameSync(join(root, c), join(root, d));
              if (mode === 'committed') { git(root, 'add', '-A'); commit(root, 'dbd move c over live d'); }
              expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
              expect((await engine.getPage(d, { sourceId }))?.content_hash).toBe(origPageD!.content_hash);
              const holdD = ((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? []).find(h => h.path === d);
              expect(holdD).toMatchObject({ path: d, code: 'rename_held', meta: { rename_from: { slug: a } } });
              const bobD = await withCallerAccess(bobAccess, () => callOp('get_page', sourceId, { slug: d }, true)) as { content_hash?: string } | null;
              expect(bobD?.content_hash).toBe(origPageD!.content_hash);
            } finally {
              if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'false');
            }
          }
        }
      }), 240_000);

    test('held restricted photo keeps its hold across out-of-selection syncs (--exclude and multimodal-off) and releases once removed in-selection', () =>
      withEnv({ ...env(), GBRAIN_EMBEDDING_MULTIMODAL: 'true', GBRAIN_EMBEDDING_IMAGE_OCR: 'false', VOYAGE_API_KEY: undefined }, async () => {
        const tag = randomUUID().slice(0, 6);
        const bobAccess = { identity: ['member:bob-example'], restricted: true, hidePrivate: true, privateReadableSources: [] as string[], satisfiedRuleIds: [] as string[], owner: false, ownerReadsRestricted: false, lineage: false };
        const addRule = async (sourceId: string) => {
          await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING', [sourceId]);
          await engine.executeRaw(
            'INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, $2, $3, $4::text[], 1)',
            [sourceId, 'alice-only', 'partners/alice-example/', ['member:alice-example']],
          );
        };

        for (const mode of ['working', 'committed'] as const) {
          const a = `partners/alice-example/h1-a-${mode}-${tag}.png`;
          const b = `public/h1-b-${mode}-${tag}.png`;
          const c = `public/h1-c-${mode}-${tag}.png`;
          const secretBytes = pngWithTag(`h1-secret-${mode}-${tag}`);
          const publicBytes = pngWithTag(`h1-public-${mode}-${tag}`);

          // R1b + R2 + R5: hold at live c survives env-less sync + unrelated edit, --exclude c, and --exclude public/**.
          {
            const { sourceId, root } = await setupManagedSource({ [a]: secretBytes, [c]: publicBytes, 'README.md': '# Seed\n' });
            await addRule(sourceId);
            expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('first_sync');
            const origPageC = await engine.getPage(c, { sourceId });
            expect(origPageC).not.toBeNull();
            if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'true');
            try {
              if (mode === 'working') renameSync(join(root, a), join(root, b));
              else { git(root, 'mv', a, b); commit(root, 'h1 move a to b'); }
              expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
              renameSync(join(root, b), join(root, c));
              if (mode === 'committed') { git(root, 'add', '-A'); commit(root, 'h1 move b over c'); }
              expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');

              // Env-less sync (GBRAIN_EMBEDDING_MULTIMODAL unset) + unrelated edit + normal sync.
              await withEnv({ ...env(), GBRAIN_EMBEDDING_MULTIMODAL: undefined, GBRAIN_EMBEDDING_IMAGE_OCR: 'false', VOYAGE_API_KEY: undefined }, async () => {
                expect(['first_sync', 'synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
              });
              writeFileSync(join(root, 'README.md'), '# Edited\n');
              if (mode === 'committed') { git(root, 'add', 'README.md'); commit(root, 'h1 edit readme'); }
              expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
              expect((await engine.getPage(c, { sourceId }))?.content_hash).toBe(origPageC!.content_hash);

              // --exclude exact path and --exclude directory glob.
              expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true, exclude: [c] })).status);
              expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
              expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true, exclude: ['public/**'] })).status);
              expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
              expect((await engine.getPage(c, { sourceId }))?.content_hash).toBe(origPageC!.content_hash);
              expect(await engine.getPage(a, { sourceId })).not.toBeNull();
              const holdC = ((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? []).find(h => h.path === c);
              expect(holdC).toMatchObject({ path: c, code: 'rename_held', meta: { rename_from: { slug: a } } });
              const bobC = await withCallerAccess(bobAccess, () => callOp('get_page', sourceId, { slug: c }, true)) as { content_hash?: string } | null;
              expect(bobC?.content_hash).toBe(origPageC!.content_hash);
            } finally {
              if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'false');
            }
          }

          // R6 + moved-while-unselected + R8: hold at b survives --exclude b AND survives mv b->c followed by env-less sync; restore clears once back in selection.
          {
            const { sourceId, root } = await setupManagedSource({ [a]: secretBytes, [c]: publicBytes, 'README.md': '# Seed\n' });
            await addRule(sourceId);
            expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('first_sync');
            const origPageC = await engine.getPage(c, { sourceId });
            expect(origPageC).not.toBeNull();
            if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'true');
            try {
              if (mode === 'working') renameSync(join(root, a), join(root, b));
              else { git(root, 'mv', a, b); commit(root, 'h1b move a to b'); }
              expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
              expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true, exclude: [b] })).status);
              renameSync(join(root, b), join(root, c));
              if (mode === 'committed') { git(root, 'add', '-A'); commit(root, 'h1b move b over c'); }
              // Even when b is already gone from disk, an env-less sync must not drop b's rename_from hold before normal sync sees c.
              await withEnv({ ...env(), GBRAIN_EMBEDDING_MULTIMODAL: undefined, GBRAIN_EMBEDDING_IMAGE_OCR: 'false', VOYAGE_API_KEY: undefined }, async () => {
                expect(['first_sync', 'synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
              });
              writeFileSync(join(root, 'README.md'), '# After env-less\n');
              if (mode === 'committed') { git(root, 'add', 'README.md'); commit(root, 'h1b edit readme after env-less'); }
              expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
              expect((await engine.getPage(c, { sourceId }))?.content_hash).toBe(origPageC!.content_hash);
              const holdC = ((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? []).find(h => h.path === c);
              expect(holdC).toMatchObject({ path: c, code: 'rename_held', meta: { rename_from: { slug: a } } });
              // Restore c to its original public bytes and move a back; after --exclude b, a normal sync leaves zero holds.
              writeFileSync(join(root, a), secretBytes);
              writeFileSync(join(root, c), publicBytes);
              if (mode === 'committed') { git(root, 'add', '-A'); commit(root, 'h1b restore a and c'); }
              expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true, exclude: [b] })).status);
              expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
              expect(((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? [])).toEqual([]);
            } finally {
              if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'false');
            }
          }

          // H1b (V1 + V5): mv b -> live c while ONLY c is excluded (via --exclude flag or sync.exclude config), then normal sync.
          for (const viaConfig of [false, true]) {
            const { sourceId, root } = await setupManagedSource({ [a]: secretBytes, [c]: publicBytes, 'README.md': '# Seed\n' });
            await addRule(sourceId);
            expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('first_sync');
            const origPageC = await engine.getPage(c, { sourceId });
            expect(origPageC).not.toBeNull();
            if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'true');
            try {
              if (mode === 'working') renameSync(join(root, a), join(root, b));
              else { git(root, 'mv', a, b); commit(root, 'h1b2 move a to b'); }
              expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
              renameSync(join(root, b), join(root, c));
              if (mode === 'committed') { git(root, 'add', '-A'); commit(root, 'h1b2 move b over live c'); }
              if (viaConfig) {
                await engine.setConfig('sync.exclude', c);
                expect(['first_sync', 'synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
                await engine.setConfig('sync.exclude', '');
              } else {
                expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true, exclude: [c] })).status);
              }
              expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
              expect((await engine.getPage(c, { sourceId }))?.content_hash).toBe(origPageC!.content_hash);
              expect(await engine.getPage(a, { sourceId })).not.toBeNull();
              const holdC = ((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? []).find(h => h.path === c);
              expect(holdC).toMatchObject({ path: c, code: 'rename_held', meta: { rename_from: { slug: a } } });
              const bobC = await withCallerAccess(bobAccess, () => callOp('get_page', sourceId, { slug: c }, true)) as { content_hash?: string } | null;
              expect(bobC?.content_hash).toBe(origPageC!.content_hash);
            } finally {
              if (viaConfig) await engine.setConfig('sync.exclude', '');
              if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'false');
            }
          }

          // H1c (H3 + H4): mv b -> live hidden page public/.h/c.png while hidden paths are unselected (--include-hidden omitted or sync.include_hidden cleared), then sync with hidden paths re-enabled.
          for (const viaConfig of [false, true]) {
            const hc = `public/.h/h1c-c-${mode}-${tag}.png`;
            const { sourceId, root } = await setupManagedSource({ [a]: secretBytes, [hc]: publicBytes, 'README.md': '# Seed\n' });
            await addRule(sourceId);
            if (viaConfig) await engine.setConfig('sync.include_hidden', 'public/.h/**');
            expect(['first_sync', 'synced']).toContain((await performManagedSync(engine, { sourceId, noPull: true, ...(viaConfig ? {} : { includeHidden: ['public/.h/**'] }) })).status);
            const origPageHC = await engine.getPage(hc, { sourceId });
            expect(origPageHC).not.toBeNull();
            if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'true');
            try {
              if (mode === 'working') renameSync(join(root, a), join(root, b));
              else { git(root, 'mv', a, b); commit(root, 'h1c move a to b'); }
              expect((await performManagedSync(engine, { sourceId, noPull: true, ...(viaConfig ? {} : { includeHidden: ['public/.h/**'] }) })).status).toBe('synced');
              renameSync(join(root, b), join(root, hc));
              if (mode === 'committed') { git(root, 'add', '-A'); commit(root, 'h1c move b over live hidden c'); }
              if (viaConfig) {
                await engine.setConfig('sync.include_hidden', '');
                expect(['first_sync', 'synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
                await engine.setConfig('sync.include_hidden', 'public/.h/**');
              } else {
                expect(['first_sync', 'synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
              }
              expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true, ...(viaConfig ? {} : { includeHidden: ['public/.h/**'] }) })).status);
              expect((await engine.getPage(hc, { sourceId }))?.content_hash).toBe(origPageHC!.content_hash);
              expect(await engine.getPage(a, { sourceId })).not.toBeNull();
              const holdHC = ((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? []).find(h => h.path === hc);
              expect(holdHC).toMatchObject({ path: hc, code: 'rename_held', meta: { rename_from: { slug: a } } });
              const bobHC = await withCallerAccess(bobAccess, () => callOp('get_page', sourceId, { slug: hc }, true)) as { content_hash?: string } | null;
              expect(bobHC?.content_hash).toBe(origPageHC!.content_hash);
            } finally {
              if (viaConfig) await engine.setConfig('sync.include_hidden', '');
              if (mode === 'working') await engine.setConfig('sync.include_working_tree', 'false');
            }
          }

          // Unreadable excluded destination (EACCES) in working mode must fail closed and retain the rename hold.
          if (mode === 'working' && (typeof process.getuid !== 'function' || process.getuid() !== 0)) {
            const { sourceId, root } = await setupManagedSource({ [a]: secretBytes, [c]: publicBytes, 'README.md': '# Seed\n' });
            await addRule(sourceId);
            expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('first_sync');
            const origPageC = await engine.getPage(c, { sourceId });
            expect(origPageC).not.toBeNull();
            await engine.setConfig('sync.include_working_tree', 'true');
            const cAbs = join(root, c);
            try {
              renameSync(join(root, a), join(root, b));
              expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
              renameSync(join(root, b), cAbs);
              chmodSync(cAbs, 0o000);
              expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true, exclude: [c] })).status);
              chmodSync(cAbs, 0o644);
              expect(['synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
              expect((await engine.getPage(c, { sourceId }))?.content_hash).toBe(origPageC!.content_hash);
              expect(await engine.getPage(a, { sourceId })).not.toBeNull();
              const holdC = ((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? []).find(h => h.path === c);
              expect(holdC).toMatchObject({ path: c, code: 'rename_held', meta: { rename_from: { slug: a } } });
              const bobC = await withCallerAccess(bobAccess, () => callOp('get_page', sourceId, { slug: c }, true)) as { content_hash?: string } | null;
              expect(bobC?.content_hash).toBe(origPageC!.content_hash);
            } finally {
              try { chmodSync(cAbs, 0o644); } catch {}
              await engine.setConfig('sync.include_working_tree', 'false');
            }
          }

          // K4: untracked live destination later added to .gitignore + excluded during one sync must keep the rename hold.
          if (mode === 'working') {
            const { sourceId, root } = await setupManagedSource({ [a]: secretBytes, 'README.md': '# Seed\n' });
            await addRule(sourceId);
            await engine.setConfig('sync.include_working_tree', 'true');
            try {
              mkdirSync(join(root, 'public'), { recursive: true });
              writeFileSync(join(root, c), publicBytes);
              expect(['first_sync', 'synced']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
              const origPageC = await engine.getPage(c, { sourceId });
              expect(origPageC).not.toBeNull();
              writeFileSync(join(root, '.gitignore'), `${c}\n`);
              renameSync(join(root, a), join(root, b));
              expect((await performManagedSync(engine, { sourceId, noPull: true })).status).toBe('synced');
              renameSync(join(root, b), join(root, c));
              expect(['first_sync', 'synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true, exclude: [c] })).status);
              expect(['first_sync', 'synced', 'up_to_date']).toContain((await performManagedSync(engine, { sourceId, noPull: true })).status);
              expect((await engine.getPage(c, { sourceId }))?.content_hash).toBe(origPageC!.content_hash);
              expect(await engine.getPage(a, { sourceId })).not.toBeNull();
              const holdC = ((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? []).find(h => h.path === c);
              expect(holdC).toMatchObject({ path: c, code: 'rename_held', meta: { rename_from: { slug: a } } });
              const bobC = await withCallerAccess(bobAccess, () => callOp('get_page', sourceId, { slug: c }, true)) as { content_hash?: string } | null;
              expect(bobC?.content_hash).toBe(origPageC!.content_hash);
            } finally {
              await engine.setConfig('sync.include_working_tree', 'false');
            }
          }
        }
      }), 240_000);
  });
}
