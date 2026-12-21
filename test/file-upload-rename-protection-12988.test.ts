/**
 * Regression suite for #12988: prevent silent attachment byte overwrite and
 * files-row takeover after a page rename or soft delete across file_upload,
 * gbrain files upload, and gbrain files upload-raw (cloud + git-storage).
 *
 * Synthetic test fixtures only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { S3Client } from '@aws-sdk/client-s3';
import { DeleteObjectCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { OperationError, operationsByName } from '../src/core/operations.ts';
import { runFiles } from '../src/commands/files.ts';
import { LocalStorage } from '../src/core/storage/local.ts';
import { S3Storage } from '../src/core/storage/s3.ts';
import { SupabaseStorage } from '../src/core/storage/supabase.ts';
import { isStorageAlreadyExistsError } from '../src/core/storage.ts';
import { atomicCopyFileSync } from '../src/core/atomic-write.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

async function catchOpError(work: () => Promise<unknown>): Promise<OperationError | null> {
  try {
    await work();
    return null;
  } catch (err) {
    if (err instanceof OperationError) return err;
    throw err;
  }
}

async function runFilesQuiet(engine: BrainEngine, args: string[]): Promise<{ stdout: string; stderr: string }> {
  const logs: string[] = [];
  const errs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...parts: unknown[]) => { logs.push(parts.map(String).join(' ')); };
  console.error = (...parts: unknown[]) => { errs.push(parts.map(String).join(' ')); };
  try {
    await runFiles(engine, args);
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
  return { stdout: logs.join('\n'), stderr: errs.join('\n') };
}

for (const backend of testBackends()) {
  describe(`#12988 attachment ownership & exclusive-write protection (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void> = async () => {};
    let workDir: string;
    let homeDir: string;
    let storageDir: string;
    let repoDir: string;
    let cwdFixtureDir: string;

    beforeAll(async () => {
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
      await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
      workDir = mkdtempSync(join(tmpdir(), `gbrain-12988-${backend}-`));
      homeDir = join(workDir, 'home');
      storageDir = join(workDir, 'storage');
      repoDir = join(workDir, 'brain-repo');
      cwdFixtureDir = mkdtempSync(join(process.cwd(), `.gb-12988-${backend}-`));
      mkdirSync(join(homeDir, '.gbrain'), { recursive: true });
      mkdirSync(storageDir, { recursive: true });
      mkdirSync(repoDir, { recursive: true });
      writeFileSync(
        join(homeDir, '.gbrain', 'config.json'),
        JSON.stringify({
          engine: backend,
          storage: { backend: 'local', bucket: 'test-bucket', localPath: storageDir },
          sync: { repo_path: repoDir },
        }),
      );
      await engine.setConfig('sync.repo_path', repoDir);
    }, 180_000);

    afterAll(async () => {
      await disposePersistenceConsumer(engine);
      await close();
      if (workDir) rmSync(workDir, { recursive: true, force: true });
      if (cwdFixtureDir) rmSync(cwdFixtureDir, { recursive: true, force: true });
    });

    beforeEach(() => _resetCliExitVerdictForTests());

    const env = () => ({ GBRAIN_HOME: homeDir, GBRAIN_INTERACTIVE: '0', CI: '1' });
    const ctxFor = (remote: boolean, sourceId = 'default') => ({
      engine,
      config: { engine: backend, storage: { backend: 'local', bucket: 'test-bucket', localPath: storageDir } },
      logger: { info() {}, warn() {}, error() {} },
      dryRun: false,
      remote,
      sourceId,
    }) as never;

    const pageId = async (slug: string, sourceId = 'default') => {
      const rows = await engine.executeRaw<{ id: number }>(
        'SELECT id FROM pages WHERE source_id = $1 AND slug = $2',
        [sourceId, slug],
      );
      return rows[0] ? Number(rows[0].id) : null;
    };

    const fileRow = async (storagePath: string) => {
      const rows = await engine.executeRaw<{
        source_id: string;
        page_slug: string | null;
        page_id: number | null;
        content_hash: string;
        size_bytes: unknown;
      }>(
        'SELECT source_id, page_slug, page_id, content_hash, size_bytes FROM files WHERE storage_path = $1',
        [storagePath],
      );
      if (!rows[0]) return null;
      return {
        ...rows[0],
        page_id: rows[0].page_id == null ? null : Number(rows[0].page_id),
        size_bytes: rows[0].size_bytes == null ? null : Number(rows[0].size_bytes),
      };
    };

    test('file_upload refuses overwrite and row takeover after page rename (local and remote callers)', () => withEnv(env(), async () => {
      const tag = randomUUID().slice(0, 8);
      const oldSlug = `notes/fu-old-${tag}`;
      const newSlug = `notes/fu-secret-new-${tag}`;
      await engine.putPage(oldSlug, { type: 'note', title: 'Alpha Old', compiled_truth: 'alpha body', timeline: '' });
      const alphaId = await pageId(oldSlug);
      expect(alphaId).not.toBeNull();

      const fileA = join(cwdFixtureDir, `dossier-${tag}.txt`);
      const bytesA = `alpha original bytes ${tag}\n`;
      writeFileSync(fileA, bytesA);

      const first = await operationsByName.file_upload!.handler(ctxFor(false), { path: fileA, page_slug: oldSlug }) as { status: string; storage_path: string };
      expect(first).toMatchObject({ status: 'uploaded', storage_path: `${oldSlug}/dossier-${tag}.txt` });

      expect(await engine.updateSlug(oldSlug, newSlug, { sourceId: 'default' })).toBe(1);
      await engine.putPage(oldSlug, { type: 'note', title: 'Beta Reused', compiled_truth: 'beta body', timeline: '' });
      const betaId = await pageId(oldSlug);
      expect(betaId).not.toBe(alphaId);

      // Different bytes via local (remote: false) AND untrusted MCP (remote: true) must both refuse.
      const bytesB = `beta attacker bytes ${tag}\n`;
      writeFileSync(fileA, bytesB);
      const localErr = await catchOpError(() =>
        operationsByName.file_upload!.handler(ctxFor(false), { path: fileA, page_slug: oldSlug }),
      );
      expect(localErr?.code).toBe('invalid_params');

      const remoteErr = await catchOpError(() =>
        operationsByName.file_upload!.handler(ctxFor(true), { path: fileA, page_slug: oldSlug }),
      );
      expect(remoteErr?.code).toBe('invalid_params');
      // Untrusted remote callers must never learn the renamed page's new slug.
      expect(remoteErr?.message).not.toContain(newSlug);

      // Identical bytes must also refuse (never steal files.page_id or return false already_exists).
      writeFileSync(fileA, bytesA);
      const identErr = await catchOpError(() =>
        operationsByName.file_upload!.handler(ctxFor(false), { path: fileA, page_slug: oldSlug }),
      );
      expect(identErr?.code).toBe('invalid_params');

      // Renamed page's stored bytes and DB row remain completely intact.
      expect(readFileSync(join(storageDir, first.storage_path), 'utf8')).toBe(bytesA);
      expect(await fileRow(first.storage_path)).toEqual({
        source_id: 'default',
        page_slug: newSlug,
        page_id: alphaId,
        content_hash: sha256(bytesA),
        size_bytes: Buffer.byteLength(bytesA),
      });
    }), 60_000);

    test('gbrain files upload refuses overwrite and identical-bytes takeover after page rename', () => withEnv(env(), async () => {
      const tag = randomUUID().slice(0, 8);
      const oldSlug = `notes/cli-old-${tag}`;
      const newSlug = `notes/cli-new-${tag}`;
      await engine.putPage(oldSlug, { type: 'note', title: 'CLI Old', compiled_truth: 'cli old', timeline: '' });
      const alphaId = await pageId(oldSlug);

      const src = join(workDir, `cli-report-${tag}.txt`);
      const bytesA = `cli alpha bytes ${tag}\n`;
      writeFileSync(src, bytesA);
      await runFilesQuiet(engine, ['upload', src, '--page', oldSlug]);
      const storagePath = `${oldSlug}/cli-report-${tag}.txt`;

      expect(await engine.updateSlug(oldSlug, newSlug, { sourceId: 'default' })).toBe(1);
      await engine.putPage(oldSlug, { type: 'note', title: 'CLI Beta', compiled_truth: 'cli beta', timeline: '' });

      // Different bytes refused.
      writeFileSync(src, `cli beta overwrite ${tag}\n`);
      const diffErr = await catchOpError(() => runFilesQuiet(engine, ['upload', src, '--page', oldSlug]));
      expect(diffErr?.code).toBe('invalid_params');

      // Identical bytes refused (never prints already uploaded or steals row).
      writeFileSync(src, bytesA);
      const sameErr = await catchOpError(() => runFilesQuiet(engine, ['upload', src, '--page', oldSlug]));
      expect(sameErr?.code).toBe('invalid_params');

      expect(readFileSync(join(storageDir, storagePath), 'utf8')).toBe(bytesA);
      expect(await fileRow(storagePath)).toEqual({
        source_id: 'default',
        page_slug: newSlug,
        page_id: alphaId,
        content_hash: sha256(bytesA),
        size_bytes: Buffer.byteLength(bytesA),
      });

      const verified = await runFilesQuiet(engine, ['verify']);
      expect(verified.stdout).toContain('0 mismatches, 0 missing');
    }), 60_000);

    test('gbrain files upload-raw (cloud media lane) refuses overwrite, pointer write, and takeover after page rename', () => withEnv(env(), async () => {
      const tag = randomUUID().slice(0, 8);
      const oldSlug = `notes/raw-cloud-old-${tag}`;
      const newSlug = `notes/raw-cloud-new-${tag}`;
      await engine.putPage(oldSlug, { type: 'note', title: 'Cloud Old', compiled_truth: 'body', timeline: '' });
      const alphaId = await pageId(oldSlug);

      const dirA = join(workDir, `img-a-${tag}`);
      const dirB = join(workDir, `img-b-${tag}`);
      mkdirSync(dirA, { recursive: true });
      mkdirSync(dirB, { recursive: true });
      const imgA = join(dirA, `diagram-${tag}.png`);
      const imgB = join(dirB, `diagram-${tag}.png`);
      const bytesA = Buffer.from(`PNG-ALPHA-${tag}`);
      const bytesB = Buffer.from(`PNG-BETA-${tag}`);
      writeFileSync(imgA, bytesA);
      writeFileSync(imgB, bytesB);

      await runFilesQuiet(engine, ['upload-raw', imgA, '--page', oldSlug]);
      const storagePath = `${oldSlug}/diagram-${tag}.png`;

      expect(await engine.updateSlug(oldSlug, newSlug, { sourceId: 'default' })).toBe(1);
      await engine.putPage(oldSlug, { type: 'note', title: 'Cloud Beta', compiled_truth: 'body2', timeline: '' });

      // Different bytes refused; no .redirect.yaml written for B.
      const diffErr = await catchOpError(() => runFilesQuiet(engine, ['upload-raw', imgB, '--page', oldSlug]));
      expect(diffErr?.code).toBe('invalid_params');
      expect(existsSync(imgB + '.redirect.yaml')).toBe(false);

      // Identical bytes refused; no .redirect.yaml written for B.
      writeFileSync(imgB, bytesA);
      const sameErr = await catchOpError(() => runFilesQuiet(engine, ['upload-raw', imgB, '--page', oldSlug]));
      expect(sameErr?.code).toBe('invalid_params');
      expect(existsSync(imgB + '.redirect.yaml')).toBe(false);

      expect(readFileSync(join(storageDir, storagePath))).toEqual(bytesA);
      expect(await fileRow(storagePath)).toEqual({
        source_id: 'default',
        page_slug: newSlug,
        page_id: alphaId,
        content_hash: `sha256:${sha256(bytesA)}`,
        size_bytes: bytesA.length,
      });
    }), 60_000);

    test('gbrain files upload-raw (git-storage lane) refuses overwrite and self-path row stealing after page rename', () => withEnv(env(), async () => {
      const tag = randomUUID().slice(0, 8);
      const oldSlug = `notes/raw-git-old-${tag}`;
      const newSlug = `notes/raw-git-new-${tag}`;
      await engine.putPage(oldSlug, { type: 'note', title: 'Git Old', compiled_truth: 'body', timeline: '' });
      const alphaId = await pageId(oldSlug);

      const dirA = join(workDir, `pdf-a-${tag}`);
      const dirB = join(workDir, `pdf-b-${tag}`);
      mkdirSync(dirA, { recursive: true });
      mkdirSync(dirB, { recursive: true });
      const pdfA = join(dirA, `memo-${tag}.pdf`);
      const pdfB = join(dirB, `memo-${tag}.pdf`);
      const bytesA = `%PDF-1.4 alpha ${tag}\n`;
      const bytesB = `%PDF-1.4 beta ${tag}\n`;
      writeFileSync(pdfA, bytesA);
      writeFileSync(pdfB, bytesB);

      const banked = await runFilesQuiet(engine, ['upload-raw', pdfA, '--page', oldSlug]);
      const parsed = JSON.parse(banked.stdout.trim()) as { path: string; storagePath: string };
      expect(readFileSync(parsed.path, 'utf8')).toBe(bytesA);

      expect(await engine.updateSlug(oldSlug, newSlug, { sourceId: 'default' })).toBe(1);
      await engine.putPage(oldSlug, { type: 'note', title: 'Git Beta', compiled_truth: 'body2', timeline: '' });

      // Different bytes refused.
      const diffErr = await catchOpError(() => runFilesQuiet(engine, ['upload-raw', pdfB, '--page', oldSlug]));
      expect(diffErr?.code).toBe('invalid_params');

      // Identical bytes from external path AND self-path pointing straight at banked file both refused.
      writeFileSync(pdfB, bytesA);
      const sameErr = await catchOpError(() => runFilesQuiet(engine, ['upload-raw', pdfB, '--page', oldSlug]));
      expect(sameErr?.code).toBe('invalid_params');

      const selfPathErr = await catchOpError(() => runFilesQuiet(engine, ['upload-raw', parsed.path, '--page', oldSlug]));
      expect(selfPathErr?.code).toBe('invalid_params');

      expect(readFileSync(parsed.path, 'utf8')).toBe(bytesA);
      expect(await fileRow(parsed.storagePath)).toEqual({
        source_id: 'default',
        page_slug: newSlug,
        page_id: alphaId,
        content_hash: `sha256:${sha256(bytesA)}`,
        size_bytes: Buffer.byteLength(bytesA),
      });
    }), 60_000);

    test('soft-deleted 72h-recoverable pages are protected across all upload entrypoints until purged; restoring re-enables same-page replacement', () => withEnv(env(), async () => {
      const tag = randomUUID().slice(0, 8);
      const slug = `notes/soft-${tag}`;
      await engine.putPage(slug, { type: 'note', title: 'Soft', compiled_truth: 'recoverable body', timeline: '' });
      const softId = await pageId(slug);

      const txt = join(cwdFixtureDir, `soft-${tag}.txt`);
      const bytesV1 = `recoverable v1 ${tag}\n`;
      writeFileSync(txt, bytesV1);
      await operationsByName.file_upload!.handler(ctxFor(false), { path: txt, page_slug: slug });
      const cloudPath = `${slug}/soft-${tag}.txt`;

      const pdf = join(workDir, `soft-git-${tag}.pdf`);
      const pdfV1 = `%PDF-1.4 soft-v1 ${tag}\n`;
      writeFileSync(pdf, pdfV1);
      const banked = await runFilesQuiet(engine, ['upload-raw', pdf, '--page', slug]);
      const gitStoragePath = (JSON.parse(banked.stdout.trim()) as { storagePath: string; path: string });

      // Soft-delete the page (enters 72h recovery window).
      expect(await engine.softDeletePage(slug, { sourceId: 'default' })).toEqual({ slug });

      // Different AND identical bytes refused across file_upload, files upload, files upload-raw (git).
      writeFileSync(txt, `overwrite attempt ${tag}\n`);
      expect((await catchOpError(() => operationsByName.file_upload!.handler(ctxFor(false), { path: txt, page_slug: slug })))?.code).toBe('invalid_params');
      expect((await catchOpError(() => runFilesQuiet(engine, ['upload', txt, '--page', slug])))?.code).toBe('invalid_params');

      writeFileSync(txt, bytesV1);
      expect((await catchOpError(() => operationsByName.file_upload!.handler(ctxFor(false), { path: txt, page_slug: slug })))?.code).toBe('invalid_params');
      expect((await catchOpError(() => runFilesQuiet(engine, ['upload', txt, '--page', slug])))?.code).toBe('invalid_params');

      writeFileSync(pdf, `%PDF-1.4 overwrite ${tag}\n`);
      expect((await catchOpError(() => runFilesQuiet(engine, ['upload-raw', pdf, '--page', slug])))?.code).toBe('invalid_params');

      // Bytes & rows remain completely intact for recovery.
      expect(readFileSync(join(storageDir, cloudPath), 'utf8')).toBe(bytesV1);
      expect(readFileSync(gitStoragePath.path, 'utf8')).toBe(pdfV1);
      expect((await fileRow(cloudPath))?.page_id).toBe(softId);
      expect((await fileRow(gitStoragePath.storagePath))?.page_id).toBe(softId);

      // Legacy slug-only row (page_id IS NULL) on a soft-deleted page is also protected.
      const legacyPath = `${slug}/legacy-${tag}.txt`;
      const legacySrc = join(cwdFixtureDir, `legacy-${tag}.txt`);
      writeFileSync(legacySrc, 'legacy overwrite');
      mkdirSync(join(storageDir, slug), { recursive: true });
      writeFileSync(join(storageDir, legacyPath), 'legacy v1');
      await engine.executeRaw(
        `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash, size_bytes, metadata)
         VALUES ('default', $1, NULL, $2, $3, $4, 9, '{"storage":"local"}'::jsonb)`,
        [slug, `legacy-${tag}.txt`, legacyPath, sha256('legacy v1')],
      );
      expect((await catchOpError(() => operationsByName.file_upload!.handler(ctxFor(false), { path: legacySrc, page_slug: slug })))?.code).toBe('invalid_params');
      expect(readFileSync(join(storageDir, legacyPath), 'utf8')).toBe('legacy v1');

      // Restoring the page re-enables legitimate same-page replacement.
      expect(await engine.restorePage(slug, { sourceId: 'default' })).toBe(true);
      const bytesV2 = `recovered v2 ${tag}\n`;
      writeFileSync(txt, bytesV2);
      const restoredUpload = await operationsByName.file_upload!.handler(ctxFor(false), { path: txt, page_slug: slug }) as { status: string };
      expect(restoredUpload.status).toBe('uploaded');
      expect(readFileSync(join(storageDir, cloudPath), 'utf8')).toBe(bytesV2);
    }), 60_000);

    test('legitimate same-page re-upload succeeds across file_upload, files upload, and files upload-raw (cloud + git)', () => withEnv(env(), async () => {
      const tag = randomUUID().slice(0, 8);
      const slug = `notes/same-page-${tag}`;
      await engine.putPage(slug, { type: 'note', title: 'Same Page', compiled_truth: 'body', timeline: '' });
      const id = await pageId(slug);

      const txt = join(cwdFixtureDir, `doc-${tag}.txt`);
      writeFileSync(txt, 'v1');
      expect(await operationsByName.file_upload!.handler(ctxFor(false), { path: txt, page_slug: slug })).toMatchObject({ status: 'uploaded' });
      expect(await operationsByName.file_upload!.handler(ctxFor(false), { path: txt, page_slug: slug })).toMatchObject({ status: 'already_exists' });

      writeFileSync(txt, 'v2-file-upload');
      expect(await operationsByName.file_upload!.handler(ctxFor(false), { path: txt, page_slug: slug })).toMatchObject({ status: 'uploaded' });
      expect(readFileSync(join(storageDir, `${slug}/doc-${tag}.txt`), 'utf8')).toBe('v2-file-upload');

      writeFileSync(txt, 'v3-cli-upload');
      await runFilesQuiet(engine, ['upload', txt, '--page', slug]);
      expect(readFileSync(join(storageDir, `${slug}/doc-${tag}.txt`), 'utf8')).toBe('v3-cli-upload');
      expect(await fileRow(`${slug}/doc-${tag}.txt`)).toMatchObject({ page_id: id, page_slug: slug, content_hash: sha256('v3-cli-upload') });

      // Cloud upload-raw same-page replace
      const img = join(workDir, `pic-${tag}.png`);
      writeFileSync(img, 'png-v1');
      await runFilesQuiet(engine, ['upload-raw', img, '--page', slug, '--no-pointer']);
      writeFileSync(img, 'png-v2');
      await runFilesQuiet(engine, ['upload-raw', img, '--page', slug, '--no-pointer']);
      expect(readFileSync(join(storageDir, `${slug}/pic-${tag}.png`), 'utf8')).toBe('png-v2');

      // Git upload-raw same-page replace
      const pdf = join(workDir, `brief-${tag}.pdf`);
      writeFileSync(pdf, 'pdf-v1');
      const r1 = JSON.parse((await runFilesQuiet(engine, ['upload-raw', pdf, '--page', slug])).stdout.trim()) as { path: string; storagePath: string };
      writeFileSync(pdf, 'pdf-v2');
      await runFilesQuiet(engine, ['upload-raw', pdf, '--page', slug]);
      expect(readFileSync(r1.path, 'utf8')).toBe('pdf-v2');
      expect((await fileRow(r1.storagePath))?.content_hash).toBe(`sha256:${sha256('pdf-v2')}`);
    }), 60_000);

    test('exclusive write blocks untracked pre-existing objects and concurrent race losers across local and git-storage', () => withEnv(env(), async () => {
      const tag = randomUUID().slice(0, 8);
      const slug = `notes/excl-${tag}`;
      await engine.putPage(slug, { type: 'note', title: 'Excl', compiled_truth: 'body', timeline: '' });

      // 1. Pre-existing untracked object in local storage (no files row yet): all 3 cloud entrypoints refuse via exclusive:true.
      const untrackedKey = `${slug}/preexisting-${tag}.txt`;
      mkdirSync(join(storageDir, slug), { recursive: true });
      writeFileSync(join(storageDir, untrackedKey), 'untracked original bytes');
      const incoming = join(cwdFixtureDir, `preexisting-${tag}.txt`);
      writeFileSync(incoming, 'clobbering bytes');

      expect((await catchOpError(() => operationsByName.file_upload!.handler(ctxFor(false), { path: incoming, page_slug: slug })))?.code).toBe('invalid_params');
      expect((await catchOpError(() => runFilesQuiet(engine, ['upload', incoming, '--page', slug])))?.code).toBe('invalid_params');
      expect(readFileSync(join(storageDir, untrackedKey), 'utf8')).toBe('untracked original bytes');
      expect(await fileRow(untrackedKey)).toBeNull();

      // 2. Pre-existing untracked file in git-storage sidecar dir: upload-raw refuses via exclusive atomic copy.
      const untrackedGitDir = join(repoDir, 'notes', '.raw', `excl-${tag}`);
      mkdirSync(untrackedGitDir, { recursive: true });
      const untrackedGitFile = join(untrackedGitDir, `untracked-${tag}.pdf`);
      writeFileSync(untrackedGitFile, 'untracked git bytes');
      const incomingPdf = join(workDir, `untracked-${tag}.pdf`);
      writeFileSync(incomingPdf, 'clobber git bytes');
      expect((await catchOpError(() => runFilesQuiet(engine, ['upload-raw', incomingPdf, '--page', slug])))?.code).toBe('invalid_params');
      expect(readFileSync(untrackedGitFile, 'utf8')).toBe('untracked git bytes');

      // 3. Concurrent race on a brand-new key: one upload wins, the other fails with invalid_params and winner's bytes survive.
      const raceSlug = `notes/race-${tag}`;
      await engine.putPage(raceSlug, { type: 'note', title: 'Race', compiled_truth: 'body', timeline: '' });
      const dir1 = join(cwdFixtureDir, `r1-${tag}`);
      const dir2 = join(cwdFixtureDir, `r2-${tag}`);
      mkdirSync(dir1, { recursive: true });
      mkdirSync(dir2, { recursive: true });
      const f1 = join(dir1, `shared-${tag}.txt`);
      const f2 = join(dir2, `shared-${tag}.txt`);
      writeFileSync(f1, 'winner-candidate-one');
      writeFileSync(f2, 'winner-candidate-two');

      const [res1, res2] = await Promise.allSettled([
        operationsByName.file_upload!.handler(ctxFor(false), { path: f1, page_slug: raceSlug }),
        operationsByName.file_upload!.handler(ctxFor(false), { path: f2, page_slug: raceSlug }),
      ]);
      const fulfilled = [res1, res2].filter(r => r.status === 'fulfilled');
      const rejected = [res1, res2].filter(r => r.status === 'rejected') as PromiseRejectedResult[];
      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);
      expect(rejected[0]!.reason).toBeInstanceOf(OperationError);
      expect((rejected[0]!.reason as OperationError).code).toBe('invalid_params');

      const raceKey = `${raceSlug}/shared-${tag}.txt`;
      const finalBytes = readFileSync(join(storageDir, raceKey), 'utf8');
      const finalRow = await fileRow(raceKey);
      expect(finalRow?.content_hash).toBe(sha256(finalBytes));
    }), 60_000);

    test('conditional ON CONFLICT WHERE backstop blocks mid-upload DB takeover and never deletes storage object', () => withEnv(env(), async () => {
      const tag = randomUUID().slice(0, 8);
      const slug = `notes/toctou-${tag}`;
      const otherSlug = `notes/toctou-other-${tag}`;
      await engine.putPage(slug, { type: 'note', title: 'Target', compiled_truth: 'body', timeline: '' });
      await engine.putPage(otherSlug, { type: 'note', title: 'Other', compiled_truth: 'body', timeline: '' });
      const otherId = await pageId(otherSlug);
      const key = `${slug}/raced-${tag}.txt`;

      const src = join(cwdFixtureDir, `raced-${tag}.txt`);
      writeFileSync(src, 'raced incoming bytes');

      // Pause inside LocalStorage.uploadFile so another page claims the files row mid-upload.
      const original = LocalStorage.prototype.uploadFile;
      let injected = false;
      LocalStorage.prototype.uploadFile = async function (this: LocalStorage, path: string, ...rest: [string, string?, string?, { exclusive?: boolean }?]) {
        const res = await original.call(this, path, ...rest);
        if (!injected && path === key) {
          injected = true;
          await engine.executeRaw(
            `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash, size_bytes, metadata)
             VALUES ('default', $1, $2, $3, $4, $5, 11, '{"storage":"local"}'::jsonb)`,
            [otherSlug, otherId, `raced-${tag}.txt`, key, sha256('other bytes')],
          );
        }
        return res;
      };
      try {
        const err = await catchOpError(() =>
          operationsByName.file_upload!.handler(ctxFor(false), { path: src, page_slug: slug }),
        );
        expect(err?.code).toBe('invalid_params');
      } finally {
        LocalStorage.prototype.uploadFile = original;
      }

      // The winning page's files row was NOT overwritten, and storage object was NOT deleted by rollback.
      expect(await fileRow(key)).toMatchObject({ page_id: otherId, page_slug: otherSlug, content_hash: sha256('other bytes') });
      expect(existsSync(join(storageDir, key))).toBe(true);
    }), 60_000);
  });
}

describe('#12988 exclusive storage backend contracts (S3, Supabase, atomicCopyFileSync)', () => {
  let httpEngine: PGLiteEngine;

  beforeAll(async () => {
    httpEngine = new PGLiteEngine();
    await httpEngine.connect({});
    await httpEngine.initSchema();
  }, 60_000);

  afterAll(async () => {
    await httpEngine?.disconnect();
  });

  test('S3 uploadFile with exclusive:true sends IfNoneMatch:* and maps 412 to StorageAlreadyExistsError without deleting', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-12988-s3-'));
    try {
      const src = join(dir, 'doc.txt');
      writeFileSync(src, 's3 payload');
      const sent: unknown[] = [];
      const client = {
        send: async (cmd: unknown) => {
          sent.push(cmd);
          if (cmd instanceof HeadObjectCommand) {
            const err = Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
            throw err;
          }
          if (cmd instanceof PutObjectCommand) {
            const err = Object.assign(new Error('PreconditionFailed'), { name: 'PreconditionFailed', $metadata: { httpStatusCode: 412 } });
            throw err;
          }
          return {};
        },
      } as unknown as S3Client;
      const s3 = new S3Storage({ backend: 's3', bucket: 'test-bucket' }, client);
      let caught: unknown;
      try {
        await s3.uploadFile('notes/old/doc.txt', src, 'text/plain', sha256('s3 payload'), { exclusive: true });
      } catch (e) {
        caught = e;
      }
      expect(isStorageAlreadyExistsError(caught)).toBe(true);
      const put = sent.find((c): c is PutObjectCommand => c instanceof PutObjectCommand);
      expect(put?.input.IfNoneMatch).toBe('*');
      expect(sent.some(c => c instanceof DeleteObjectCommand)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Supabase uploadFile with exclusive:true sends x-upsert:false and maps 409 to StorageAlreadyExistsError', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-12988-sb-'));
    try {
      const src = join(dir, 'doc.txt');
      writeFileSync(src, 'supabase payload');
      let seenUpsert: string | undefined;
      const sb = new SupabaseStorage(
        { backend: 'supabase', bucket: 'brain-files', projectUrl: 'https://example.test', serviceRoleKey: 'test-key' },
        async (_url, init) => {
          seenUpsert = (init.headers as Record<string, string>)['x-upsert'];
          return new Response(JSON.stringify({ statusCode: '409', error: 'Duplicate', message: 'The resource already exists' }), { status: 409 });
        },
      );
      let caught: unknown;
      try {
        await sb.uploadFile('notes/old/doc.txt', src, 'text/plain', sha256('supabase payload'), { exclusive: true });
      } catch (e) {
        caught = e;
      }
      expect(seenUpsert).toBe('false');
      expect(isStorageAlreadyExistsError(caught)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('file_upload through real S3 and Supabase HTTP endpoints sends exclusive headers and refuses 412/409 as invalid_params without deleting', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-12988-http-'));
    const s3Methods: string[] = [];
    const captured: { s3IfNoneMatch: string | null; sbUpsert: string | null } = {
      s3IfNoneMatch: null,
      sbUpsert: null,
    };
    const s3Server = Bun.serve({
      port: 0,
      fetch: (req) => {
        s3Methods.push(req.method);
        if (req.method === 'HEAD') return new Response(null, { status: 404 });
        if (req.method === 'PUT') {
          captured.s3IfNoneMatch = req.headers.get('if-none-match');
          return new Response('<Error><Code>PreconditionFailed</Code></Error>', { status: 412 });
        }
        return new Response(null, { status: 200 });
      },
    });
    const sbServer = Bun.serve({
      port: 0,
      fetch: (req) => {
        captured.sbUpsert = req.headers.get('x-upsert');
        return new Response(JSON.stringify({ statusCode: '409', error: 'Duplicate', message: 'The resource already exists' }), { status: 409 });
      },
    });
    try {
      await httpEngine.putPage('notes/http-test', { type: 'note', title: 'HTTP', compiled_truth: 'body', timeline: '' });
      const src = join(dir, 'claim.txt');
      writeFileSync(src, 'http exclusive bytes');

      const s3Ctx = {
        engine: httpEngine,
        config: {
          engine: 'pglite',
          storage: {
            backend: 's3',
            bucket: 'test-bucket',
            region: 'us-east-1',
            endpoint: `http://127.0.0.1:${s3Server.port}`,
            accessKeyId: 'test-key',
            secretAccessKey: 'test-secret',
          },
        },
        logger: { info() {}, warn() {}, error() {} },
        dryRun: false,
        remote: false,
        sourceId: 'default',
      } as never;
      const s3Err = await catchOpError(() =>
        operationsByName.file_upload!.handler(s3Ctx, { path: src, page_slug: 'notes/http-test' }),
      );
      expect(s3Err?.code).toBe('invalid_params');
      expect(captured.s3IfNoneMatch).toBe('*');
      expect(s3Methods).not.toContain('DELETE');

      const sbCtx = {
        engine: httpEngine,
        config: {
          engine: 'pglite',
          storage: {
            backend: 'supabase',
            bucket: 'brain-files',
            projectUrl: `http://127.0.0.1:${sbServer.port}`,
            serviceRoleKey: 'test-service-key',
          },
        },
        logger: { info() {}, warn() {}, error() {} },
        dryRun: false,
        remote: false,
        sourceId: 'default',
      } as never;
      const sbErr = await catchOpError(() =>
        operationsByName.file_upload!.handler(sbCtx, { path: src, page_slug: 'notes/http-test' }),
      );
      expect(sbErr?.code).toBe('invalid_params');
      expect(captured.sbUpsert).toBe('false');

      const rows = await httpEngine.executeRaw('SELECT 1 FROM files WHERE storage_path = $1', ['notes/http-test/claim.txt']);
      expect(rows).toEqual([]);
    } finally {
      s3Server.stop(true);
      sbServer.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('atomicCopyFileSync with exclusive:true refuses existing destination and leaves original bytes intact', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-12988-atomic-'));
    try {
      const src = join(dir, 'new.pdf');
      const dest = join(dir, 'existing.pdf');
      writeFileSync(src, 'new bytes');
      writeFileSync(dest, 'original bytes');
      let caught: unknown;
      try {
        atomicCopyFileSync(src, dest, { exclusive: true });
      } catch (e) {
        caught = e;
      }
      expect(isStorageAlreadyExistsError(caught)).toBe(true);
      expect(readFileSync(dest, 'utf8')).toBe('original bytes');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
