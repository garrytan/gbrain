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
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { OperationError, operationsByName } from '../src/core/operations.ts';
import { runFiles } from '../src/commands/files.ts';
import { LocalStorage } from '../src/core/storage/local.ts';
import { isStorageAlreadyExistsError } from '../src/core/storage.ts';
import { atomicCopyFileSync } from '../src/core/atomic-write.ts';
import { claimUnboundFileOwner, FILES_OWNERSHIP_UPSERT_WHERE_SQL } from '../src/core/engine-sql/file-upload-guard.ts';
import { executeRawJsonb, FILES_METADATA_MERGE_SQL } from '../src/core/sql-query.ts';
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

async function withExecuteRawHook<T>(
  engine: BrainEngine,
  hook: (
    next: BrainEngine['executeRaw'],
    sql: string,
    params?: unknown[],
    opts?: { signal?: AbortSignal },
  ) => Promise<Record<string, unknown>[]>,
  work: () => Promise<T>,
): Promise<T> {
  const hadOwn = Object.prototype.hasOwnProperty.call(engine, 'executeRaw');
  const orig = engine.executeRaw;
  (engine as { executeRaw: BrainEngine['executeRaw'] }).executeRaw = function (
    this: BrainEngine,
    sql: string,
    params?: unknown[],
    opts?: { signal?: AbortSignal },
  ) {
    return hook(orig.bind(this) as BrainEngine['executeRaw'], sql, params, opts) as Promise<never>;
  };
  try {
    return await work();
  } finally {
    if (hadOwn) {
      (engine as { executeRaw: BrainEngine['executeRaw'] }).executeRaw = orig;
    } else {
      delete (engine as Partial<BrainEngine>).executeRaw;
    }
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

      const raceKey = `${raceSlug}/shared-${tag}.txt`;
      // Synchronize both racers inside LocalStorage.uploadFile so both pass inspectFileUploadOwnership
      // as unowned (exclusive:true) and race atomic exclusive creation deterministically.
      const origUpload = LocalStorage.prototype.uploadFile;
      const seenExclusive: boolean[] = [];
      let arrived = 0;
      let releaseBarrier!: () => void;
      const barrier = new Promise<void>(resolve => { releaseBarrier = resolve; });
      LocalStorage.prototype.uploadFile = async function (
        this: LocalStorage,
        path: string,
        localPath: string,
        contentType?: string,
        contentHash?: string,
        options?: { exclusive?: boolean },
      ) {
        if (path === raceKey) {
          seenExclusive.push(Boolean(options?.exclusive));
          arrived += 1;
          if (arrived === 2) releaseBarrier();
          await barrier;
        }
        return origUpload.call(this, path, localPath, contentType, contentHash, options);
      };
      let res1: PromiseSettledResult<unknown>;
      let res2: PromiseSettledResult<unknown>;
      try {
        [res1, res2] = await Promise.allSettled([
          operationsByName.file_upload!.handler(ctxFor(false), { path: f1, page_slug: raceSlug }),
          operationsByName.file_upload!.handler(ctxFor(false), { path: f2, page_slug: raceSlug }),
        ]);
      } finally {
        releaseBarrier();
        LocalStorage.prototype.uploadFile = origUpload;
      }
      expect(seenExclusive).toEqual([true, true]);
      const fulfilled = [res1, res2].filter(r => r.status === 'fulfilled');
      const rejected = [res1, res2].filter(r => r.status === 'rejected') as PromiseRejectedResult[];
      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);
      expect(rejected[0]!.reason).toBeInstanceOf(OperationError);
      expect((rejected[0]!.reason as OperationError).code).toBe('invalid_params');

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
      } finally {
        // Clean up the intentionally hash-mismatched fixture row so later verify tests stay order-independent.
        await engine.executeRaw('DELETE FROM files WHERE storage_path = $1', [key]);
        rmSync(join(storageDir, key), { force: true });
      }
    }), 60_000);

    test('unbound row claim binds owner before storage write, refuses concurrent claim or soft-delete, and tracks rename', () => withEnv(env(), async () => {
      const tag = randomUUID().slice(0, 8);

      // 1. Identical-bytes upload binds an unbound (page_id IS NULL) row to the claiming page.
      const bindSlug = `notes/unbound-bind-${tag}`;
      const bindFile = join(cwdFixtureDir, `legacy-${tag}.txt`);
      writeFileSync(bindFile, 'legacy bytes');
      await engine.putPage(bindSlug, { type: 'note', title: 'Bind', compiled_truth: 'body', timeline: '' });
      const bindId = await pageId(bindSlug);
      const bindKey = `${bindSlug}/legacy-${tag}.txt`;
      mkdirSync(join(storageDir, bindSlug), { recursive: true });
      writeFileSync(join(storageDir, bindKey), 'legacy bytes');
      await engine.executeRaw(
        `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash, size_bytes, metadata)
         VALUES ('default', $1, NULL, $2, $3, $4, 12, '{"storage":"local"}'::jsonb)`,
        [bindSlug, `legacy-${tag}.txt`, bindKey, sha256('legacy bytes')],
      );
      const already = await operationsByName.file_upload!.handler(ctxFor(false), { path: bindFile, page_slug: bindSlug }) as Record<string, unknown>;
      expect(already.status).toBe('already_exists');
      expect(await fileRow(bindKey)).toMatchObject({ page_id: bindId, page_slug: bindSlug });

      // 2. Different-bytes upload adopting an unbound row refuses BEFORE touching storage if target page is soft-deleted
      //    or concurrently claimed by another page.
      const raceSlug = `notes/unbound-race-${tag}`;
      const raceFile = join(cwdFixtureDir, `adopt-${tag}.txt`);
      writeFileSync(raceFile, 'new adopting bytes');
      await engine.putPage(raceSlug, { type: 'note', title: 'Adopt', compiled_truth: 'body', timeline: '' });
      const raceKey = `${raceSlug}/adopt-${tag}.txt`;
      mkdirSync(join(storageDir, raceSlug), { recursive: true });
      writeFileSync(join(storageDir, raceKey), 'untouched legacy bytes');
      await engine.executeRaw(
        `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash, size_bytes, metadata)
         VALUES ('default', $1, NULL, $2, $3, $4, 22, '{"storage":"local"}'::jsonb)`,
        [raceSlug, `adopt-${tag}.txt`, raceKey, sha256('untouched legacy bytes')],
      );

      // Pause after inspectFileUploadOwnership and soft-delete raceSlug before claimUnboundFileOwner runs.
      let softDeletedDuringClaim = false;
      try {
        await withExecuteRawHook(
          engine,
          async (next, sql, params, opts) => {
            if (!softDeletedDuringClaim && sql.includes('UPDATE files') && sql.includes('SET source_id = $2') && params?.[0] === raceKey) {
              softDeletedDuringClaim = true;
              await next('UPDATE pages SET deleted_at = NOW() WHERE slug = $1', [raceSlug]);
            }
            return next(sql, params, opts);
          },
          async () => {
            const err = await catchOpError(() =>
              operationsByName.file_upload!.handler(ctxFor(false), { path: raceFile, page_slug: raceSlug }),
            );
            expect(err?.code).toBe('invalid_params');
            // Storage bytes were never overwritten because claim failed before uploadUnchangedFile ran.
            expect(readFileSync(join(storageDir, raceKey), 'utf8')).toBe('untouched legacy bytes');
            expect((await fileRow(raceKey))?.page_id).toBeNull();
          },
        );
      } finally {
        await engine.executeRaw('DELETE FROM files WHERE storage_path = $1', [raceKey]);
        rmSync(join(storageDir, raceKey), { force: true });
      }
      expect(softDeletedDuringClaim).toBe(true);

      // 3. Concurrent rename during unbound claim refreshes files.page_slug to the renamed slug.
      const renOld = `notes/unbound-ren-old-${tag}`;
      const renNew = `notes/unbound-ren-new-${tag}`;
      const renFile = join(cwdFixtureDir, `ren-${tag}.txt`);
      writeFileSync(renFile, 'rename legacy bytes');
      await engine.putPage(renOld, { type: 'note', title: 'RenOld', compiled_truth: 'body', timeline: '' });
      const renId = await pageId(renOld);
      const renKey = `${renOld}/ren-${tag}.txt`;
      mkdirSync(join(storageDir, renOld), { recursive: true });
      writeFileSync(join(storageDir, renKey), 'rename legacy bytes');
      await engine.executeRaw(
        `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash, size_bytes, metadata)
         VALUES ('default', $1, NULL, $2, $3, $4, 19, '{"storage":"local"}'::jsonb)`,
        [renOld, `ren-${tag}.txt`, renKey, sha256('rename legacy bytes')],
      );
      let renamedBeforeClaim = false;
      await withExecuteRawHook(
        engine,
        async (next, sql, params, opts) => {
          if (!renamedBeforeClaim && sql.includes('UPDATE files') && sql.includes('SET source_id = $2') && params?.[0] === renKey) {
            renamedBeforeClaim = true;
            await next('UPDATE pages SET slug = $1 WHERE id = $2', [renNew, renId]);
          }
          return next(sql, params, opts);
        },
        async () => {
          const res = await operationsByName.file_upload!.handler(ctxFor(false), { path: renFile, page_slug: renOld }) as Record<string, unknown>;
          expect(res.status).toBe('already_exists');
          expect(await fileRow(renKey)).toMatchObject({ page_id: renId, page_slug: renNew });
        },
      );
      expect(renamedBeforeClaim).toBe(true);
    }), 60_000);

    test('DB-error rollback deletes newly created exclusive blobs but preserves replaced blobs on same-page error', () => withEnv(env(), async () => {
      const tag = randomUUID().slice(0, 8);
      const slug = `notes/rollback-${tag}`;
      await engine.putPage(slug, { type: 'note', title: 'Rollback', compiled_truth: 'body', timeline: '' });

      // 1. Brand-new exclusive upload whose DB insert fails deletes the new storage blob.
      const newKey = `${slug}/new-fail-${tag}.txt`;
      const newSrc = join(cwdFixtureDir, `new-fail-${tag}.txt`);
      writeFileSync(newSrc, 'ephemeral failed upload');

      await withExecuteRawHook(
        engine,
        async (next, sql, params, opts) => {
          if (sql.includes('INSERT INTO files') && params?.includes(newKey)) {
            throw new Error('simulated db insert failure');
          }
          return next(sql, params, opts);
        },
        async () => {
          let caught: unknown;
          try {
            await operationsByName.file_upload!.handler(ctxFor(false), { path: newSrc, page_slug: slug });
          } catch (e) {
            caught = e;
          }
          expect(caught).toBeInstanceOf(Error);
          expect((caught as Error).message).toContain('simulated db insert failure');
        },
      );
      expect(existsSync(join(storageDir, newKey))).toBe(false);
      expect(await fileRow(newKey)).toBeNull();

      // 2. Same-page replacement (exclusive=false) whose DB upsert fails must NOT delete the storage blob.
      const existingKey = `${slug}/keep-existing-${tag}.txt`;
      const existingSrc = join(cwdFixtureDir, `keep-existing-${tag}.txt`);
      writeFileSync(existingSrc, 'v1 committed bytes');
      await operationsByName.file_upload!.handler(ctxFor(false), { path: existingSrc, page_slug: slug });

      writeFileSync(existingSrc, 'v2 replacement bytes');
      try {
        await withExecuteRawHook(
          engine,
          async (next, sql, params, opts) => {
            if (sql.includes('INSERT INTO files') && params?.includes(existingKey)) {
              throw new Error('simulated db upsert failure');
            }
            return next(sql, params, opts);
          },
          async () => {
            let caught: unknown;
            try {
              await operationsByName.file_upload!.handler(ctxFor(false), { path: existingSrc, page_slug: slug });
            } catch (e) {
              caught = e;
            }
            expect(caught).toBeInstanceOf(Error);
            expect((caught as Error).message).toContain('simulated db upsert failure');
          },
        );
        expect(existsSync(join(storageDir, existingKey))).toBe(true);
      } finally {
        await engine.executeRaw('DELETE FROM files WHERE storage_path = $1', [existingKey]);
        rmSync(join(storageDir, existingKey), { force: true });
      }
    }), 60_000);

    test('upload-raw cloud lane refuses soft-deleted page, untracked blob, and concurrent DB conflict without writing .redirect.yaml', () => withEnv(env(), async () => {
      const tag = randomUUID().slice(0, 8);
      const slug = `notes/raw-cloud-edge-${tag}`;
      await engine.putPage(slug, { type: 'note', title: 'RawCloudEdge', compiled_truth: 'body', timeline: '' });

      // 1. Untracked pre-existing object in storage: upload-raw cloud lane refuses and writes no .redirect.yaml.
      const untrackedImg = join(workDir, `untracked-${tag}.png`);
      writeFileSync(untrackedImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]));
      const untrackedKey = `${slug}/untracked-${tag}.png`;
      mkdirSync(join(storageDir, slug), { recursive: true });
      writeFileSync(join(storageDir, untrackedKey), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xaa, 0xbb]));
      try {
        const err = await catchOpError(() => runFilesQuiet(engine, ['upload-raw', untrackedImg, '--page', slug]));
        expect(err?.code).toBe('invalid_params');
        expect(existsSync(untrackedImg + '.redirect.yaml')).toBe(false);
        expect(Buffer.compare(readFileSync(join(storageDir, untrackedKey)), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xaa, 0xbb]))).toBe(0);
      } finally {
        rmSync(join(storageDir, untrackedKey), { force: true });
      }

      // 2. Concurrent DB conflict mid-upload: upload-raw cloud lane refuses and writes no .redirect.yaml.
      const otherSlug = `notes/raw-cloud-other-${tag}`;
      await engine.putPage(otherSlug, { type: 'note', title: 'Other', compiled_truth: 'body', timeline: '' });
      const otherId = await pageId(otherSlug);
      const racedImg = join(workDir, `raced-${tag}.png`);
      writeFileSync(racedImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x02]));
      const racedKey = `${slug}/raced-${tag}.png`;

      const original = LocalStorage.prototype.uploadFile;
      let injected = false;
      LocalStorage.prototype.uploadFile = async function (this: LocalStorage, path: string, ...rest: [string, string?, string?, { exclusive?: boolean }?]) {
        const res = await original.call(this, path, ...rest);
        if (!injected && path === racedKey) {
          injected = true;
          await engine.executeRaw(
            `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash, size_bytes, metadata)
             VALUES ('default', $1, $2, $3, $4, $5, 6, '{"storage":"local"}'::jsonb)`,
            [otherSlug, otherId, `raced-${tag}.png`, racedKey, sha256('winner-img')],
          );
        }
        return res;
      };
      try {
        try {
          const err = await catchOpError(() => runFilesQuiet(engine, ['upload-raw', racedImg, '--page', slug]));
          expect(err?.code).toBe('invalid_params');
        } finally {
          LocalStorage.prototype.uploadFile = original;
        }
        expect(existsSync(racedImg + '.redirect.yaml')).toBe(false);
        expect(await fileRow(racedKey)).toMatchObject({ page_id: otherId, page_slug: otherSlug });
      } finally {
        await engine.executeRaw('DELETE FROM files WHERE storage_path = $1', [racedKey]);
        rmSync(join(storageDir, racedKey), { force: true });
      }

      // 3. Soft-deleted 72h-recoverable page: upload-raw cloud lane refuses and writes no .redirect.yaml.
      const sdSlug = `notes/raw-cloud-sd-${tag}`;
      await engine.putPage(sdSlug, { type: 'note', title: 'RawCloudSD', compiled_truth: 'body', timeline: '' });
      const sdId = await pageId(sdSlug);
      const sdImgA = join(workDir, `sd-${tag}.png`);
      const sdBytesA = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11]);
      writeFileSync(sdImgA, sdBytesA);
      await runFilesQuiet(engine, ['upload-raw', sdImgA, '--page', sdSlug]);
      await engine.softDeletePage(sdSlug);

      const sdDirB = join(workDir, `sd-b-${tag}`);
      mkdirSync(sdDirB, { recursive: true });
      const sdImgB = join(sdDirB, `sd-${tag}.png`);
      writeFileSync(sdImgB, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x22]));
      const sdErr = await catchOpError(() => runFilesQuiet(engine, ['upload-raw', sdImgB, '--page', sdSlug]));
      expect(sdErr?.code).toBe('invalid_params');
      expect(existsSync(sdImgB + '.redirect.yaml')).toBe(false);
      const sdKey = `${sdSlug}/sd-${tag}.png`;
      expect(Buffer.compare(readFileSync(join(storageDir, sdKey)), sdBytesA)).toBe(0);
      expect(await fileRow(sdKey)).toMatchObject({ page_id: sdId, page_slug: sdSlug, content_hash: `sha256:${sha256(sdBytesA)}` });
    }), 60_000);

    test('failed upload over unbound row rolls back ownership claim and preserves original source bytes', () => withEnv(env(), async () => {
      const tag = randomUUID().slice(0, 8);
      const otherSource = `src-${tag}`;
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING`, [otherSource]);
      const slug = `notes/unbound-rb-${tag}`;
      await engine.putPage(slug, { type: 'note', title: 'OtherSrcPage', compiled_truth: 'body', timeline: '' }, { sourceId: otherSource });
      const key = `${slug}/prepage-${tag}.txt`;
      mkdirSync(join(storageDir, slug), { recursive: true });
      writeFileSync(join(storageDir, key), 'source-a prepage bytes');
      await engine.executeRaw(
        `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash, size_bytes, metadata)
         VALUES ('default', $1, NULL, $2, $3, $4, 22, '{"storage":"local"}'::jsonb)`,
        [slug, `prepage-${tag}.txt`, key, sha256('source-a prepage bytes')],
      );

      const incoming = join(cwdFixtureDir, `prepage-${tag}.txt`);
      writeFileSync(incoming, 'source-b replacement bytes');
      const original = LocalStorage.prototype.uploadFile;
      LocalStorage.prototype.uploadFile = async function (this: LocalStorage, path: string, ...rest: [string, string?, string?, { exclusive?: boolean }?]) {
        if (path === key) throw new Error('simulated storage 503');
        return original.call(this, path, ...rest);
      };
      try {
        const err = await catchOpError(() =>
          operationsByName.file_upload!.handler(ctxFor(false, otherSource), { path: incoming, page_slug: slug }),
        );
        expect(err?.code).toBe('storage_error');
      } finally {
        LocalStorage.prototype.uploadFile = original;
      }

      // Ownership claim was rolled back: row stays unbound on 'default', bytes untouched.
      expect(await fileRow(key)).toMatchObject({ source_id: 'default', page_id: null, page_slug: slug, content_hash: sha256('source-a prepage bytes') });
      expect(readFileSync(join(storageDir, key), 'utf8')).toBe('source-a prepage bytes');
    }), 60_000);

    test('CLI files upload and upload-raw cloud lane honor --source, bind page_id, and guard non-default sources', () => withEnv(env(), async () => {
      const tag = randomUUID().slice(0, 8);
      const workSource = `work-${tag}`;
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING`, [workSource]);

      // 1. gbrain files upload --source <id> binds (source_id, page_id) and allows legitimate same-page re-upload
      //    even when the original attachment was uploaded via file_upload.
      const docSlug = `notes/work-doc-${tag}`;
      await engine.putPage(docSlug, { type: 'note', title: 'WorkDoc', compiled_truth: 'body', timeline: '' }, { sourceId: workSource });
      const docId = await pageId(docSlug, workSource);
      const docFile = join(cwdFixtureDir, `spec-${tag}.txt`);
      writeFileSync(docFile, 'work doc v1');
      await operationsByName.file_upload!.handler(ctxFor(false, workSource), { path: docFile, page_slug: docSlug });

      writeFileSync(docFile, 'work doc v2 via cli');
      await runFilesQuiet(engine, ['upload', docFile, '--page', docSlug, '--source', workSource]);
      const docKey = `${docSlug}/spec-${tag}.txt`;
      expect(await fileRow(docKey)).toMatchObject({ source_id: workSource, page_id: docId, page_slug: docSlug, content_hash: sha256('work doc v2 via cli') });
      expect(readFileSync(join(storageDir, docKey), 'utf8')).toBe('work doc v2 via cli');

      // Refuses --source __all__.
      const allErr = await catchOpError(() => runFilesQuiet(engine, ['upload', docFile, '--page', docSlug, '--source', '__all__']));
      expect(allErr?.code).toBe('invalid_params');

      // 2. gbrain files upload-raw (cloud lane) --source <id> binds (source_id, page_id) and protects soft-deleted pages.
      const imgSlug = `notes/work-img-${tag}`;
      await engine.putPage(imgSlug, { type: 'note', title: 'WorkImg', compiled_truth: 'body', timeline: '' }, { sourceId: workSource });
      const imgId = await pageId(imgSlug, workSource);
      const imgFile = join(workDir, `chart-${tag}.png`);
      const imgV1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x31]);
      writeFileSync(imgFile, imgV1);
      await runFilesQuiet(engine, ['upload-raw', imgFile, '--page', imgSlug, '--source', workSource, '--no-pointer']);
      const imgKey = `${imgSlug}/chart-${tag}.png`;
      expect(await fileRow(imgKey)).toMatchObject({ source_id: workSource, page_id: imgId, page_slug: imgSlug, content_hash: `sha256:${sha256(imgV1)}` });

      const imgV2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x32]);
      writeFileSync(imgFile, imgV2);
      await runFilesQuiet(engine, ['upload-raw', imgFile, '--page', imgSlug, '--source', workSource, '--no-pointer']);
      expect(await fileRow(imgKey)).toMatchObject({ source_id: workSource, page_id: imgId, content_hash: `sha256:${sha256(imgV2)}` });

      // Soft-deleting the page in workSource blocks subsequent upload-raw from both workSource and default.
      await engine.softDeletePage(imgSlug, { sourceId: workSource });
      const [sdCheck] = await engine.executeRaw<{ deleted_at: unknown }>('SELECT deleted_at FROM pages WHERE source_id = $1 AND slug = $2', [workSource, imgSlug]);
      expect(sdCheck?.deleted_at).not.toBeNull();
      const imgV3 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x33]);
      writeFileSync(imgFile, imgV3);
      expect((await catchOpError(() => runFilesQuiet(engine, ['upload-raw', imgFile, '--page', imgSlug, '--source', workSource])))?.code).toBe('invalid_params');
      expect((await catchOpError(() => runFilesQuiet(engine, ['upload-raw', imgFile, '--page', imgSlug])))?.code).toBe('invalid_params');
      expect(Buffer.compare(readFileSync(join(storageDir, imgKey)), imgV2)).toBe(0);
    }), 60_000);

    test('unbound files rows owned by another source cannot be hijacked or overwritten across cloud, git, remote, or SQL paths', () => withEnv(env(), async () => {
      const tag = randomUUID().slice(0, 8);
      const srcA = `src-a-${tag}`;
      const srcB = `src-b-${tag}`;
      const repoA = join(workDir, `repo-a-${tag}`);
      const repoB = join(workDir, `repo-b-${tag}`);
      mkdirSync(repoA, { recursive: true });
      mkdirSync(repoB, { recursive: true });
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2) ON CONFLICT (id) DO NOTHING`, [srcA, repoA]);
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2) ON CONFLICT (id) DO NOTHING`, [srcB, repoB]);

      // 1. Explicit non-default source-a creates an unbound cloud row (before page exists in source-a).
      const cloudSlug = `notes/xsrc-cloud-${tag}`;
      await engine.putPage(cloudSlug, { type: 'note', title: 'SrcBCloud', compiled_truth: 'body', timeline: '' }, { sourceId: srcB });
      const srcBCloudId = await pageId(cloudSlug, srcB);
      const cloudFile = join(cwdFixtureDir, `plan-${tag}.txt`);
      writeFileSync(cloudFile, 'source-a cloud secret bytes');
      await runFilesQuiet(engine, ['upload', cloudFile, '--page', cloudSlug, '--source', srcA]);
      const cloudKey = `${cloudSlug}/plan-${tag}.txt`;
      expect(await fileRow(cloudKey)).toMatchObject({ source_id: srcA, page_id: null, page_slug: cloudSlug, content_hash: sha256('source-a cloud secret bytes') });

      // Identical-bytes and different-bytes uploads from source-b must be refused across file_upload (local+remote), files upload, and upload-raw (cloud).
      expect((await catchOpError(() => operationsByName.file_upload!.handler(ctxFor(false, srcB), { path: cloudFile, page_slug: cloudSlug })))?.code).toBe('invalid_params');
      const remCloudErr = await catchOpError(() => operationsByName.file_upload!.handler(ctxFor(true, srcB), { path: cloudFile, page_slug: cloudSlug }));
      expect(remCloudErr?.code).toBe('invalid_params');
      expect(remCloudErr?.message).not.toContain(srcA);
      expect((await catchOpError(() => runFilesQuiet(engine, ['upload', cloudFile, '--page', cloudSlug, '--source', srcB])))?.code).toBe('invalid_params');

      writeFileSync(cloudFile, 'source-b overwrite attempt');
      expect((await catchOpError(() => operationsByName.file_upload!.handler(ctxFor(false, srcB), { path: cloudFile, page_slug: cloudSlug })))?.code).toBe('invalid_params');
      expect((await catchOpError(() => runFilesQuiet(engine, ['upload', cloudFile, '--page', cloudSlug, '--source', srcB])))?.code).toBe('invalid_params');
      const cloudImg = join(workDir, `banner-${tag}.png`);
      writeFileSync(cloudImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x41]));
      await runFilesQuiet(engine, ['upload-raw', cloudImg, '--page', cloudSlug, '--source', srcA, '--no-pointer']);
      const cloudImgKey = `${cloudSlug}/banner-${tag}.png`;
      writeFileSync(cloudImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x42]));
      expect((await catchOpError(() => runFilesQuiet(engine, ['upload-raw', cloudImg, '--page', cloudSlug, '--source', srcB, '--no-pointer'])))?.code).toBe('invalid_params');
      expect(readFileSync(join(storageDir, cloudKey), 'utf8')).toBe('source-a cloud secret bytes');
      expect(await fileRow(cloudKey)).toMatchObject({ source_id: srcA, page_id: null, page_slug: cloudSlug });
      expect(await fileRow(cloudImgKey)).toMatchObject({ source_id: srcA, page_id: null, page_slug: cloudSlug });

      // Direct SQL backstops reject cross-source claim and upsert on source-a's unbound row.
      expect(srcBCloudId).not.toBeNull();
      expect(await claimUnboundFileOwner(engine, {
        storagePath: cloudKey,
        sourceId: srcB,
        targetPageId: srcBCloudId!,
        pageSlug: cloudSlug,
        filename: `plan-${tag}.txt`,
        allowLegacyDefaultAdopt: true,
      })).toBe(false);
      const stolenRows = await executeRawJsonb(
        engine,
        `INSERT INTO files (page_slug, filename, storage_path, mime_type, size_bytes, content_hash, source_id, page_id, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
         ON CONFLICT (storage_path) DO UPDATE SET
           content_hash = EXCLUDED.content_hash,
           source_id = EXCLUDED.source_id,
           page_id = EXCLUDED.page_id,
           ${FILES_METADATA_MERGE_SQL}
         WHERE ${FILES_OWNERSHIP_UPSERT_WHERE_SQL}
         RETURNING 1`,
        [cloudSlug, `plan-${tag}.txt`, cloudKey, 'text/plain', 26, sha256('source-b overwrite attempt'), srcB, srcBCloudId],
        [{ storage: 'local' }],
      );
      expect(stolenRows).toEqual([]);

      // Same-source source-a can claim its own unbound row once its page is created.
      await engine.putPage(cloudSlug, { type: 'note', title: 'SrcACloud', compiled_truth: 'body', timeline: '' }, { sourceId: srcA });
      const srcACloudId = await pageId(cloudSlug, srcA);
      writeFileSync(cloudFile, 'source-a updated bytes');
      await runFilesQuiet(engine, ['upload', cloudFile, '--page', cloudSlug, '--source', srcA]);
      expect(await fileRow(cloudKey)).toMatchObject({ source_id: srcA, page_id: srcACloudId, content_hash: sha256('source-a updated bytes') });

      // 2. Git-lane unbound rows (both non-default source-a and legacy 'default') cannot be stolen by source-b.
      const gitSlug = `notes/xsrc-git-${tag}`;
      await engine.putPage(gitSlug, { type: 'note', title: 'SrcBGit', compiled_truth: 'body', timeline: '' }, { sourceId: srcB });
      const gitFile = join(workDir, `memo-${tag}.txt`);
      writeFileSync(gitFile, 'source-a git memo');
      const gitBanked = JSON.parse((await runFilesQuiet(engine, ['upload-raw', gitFile, '--page', gitSlug, '--source', srcA])).stdout.trim()) as { path: string; storagePath: string };
      expect(await fileRow(gitBanked.storagePath)).toMatchObject({ source_id: srcA, page_id: null, page_slug: gitSlug });

      writeFileSync(gitFile, 'source-b git hijack');
      expect((await catchOpError(() => runFilesQuiet(engine, ['upload-raw', gitFile, '--page', gitSlug, '--source', srcB])))?.code).toBe('invalid_params');
      expect(await fileRow(gitBanked.storagePath)).toMatchObject({ source_id: srcA, page_id: null, content_hash: `sha256:${sha256('source-a git memo')}` });
      expect(readFileSync(gitBanked.path, 'utf8')).toBe('source-a git memo');

      const defGitSlug = `notes/xsrc-defgit-${tag}`;
      await engine.putPage(defGitSlug, { type: 'note', title: 'SrcBDefGit', compiled_truth: 'body', timeline: '' }, { sourceId: srcB });
      const defGitFile = join(workDir, `defmemo-${tag}.txt`);
      writeFileSync(defGitFile, 'default git memo');
      const defGitBanked = JSON.parse((await runFilesQuiet(engine, ['upload-raw', defGitFile, '--page', defGitSlug])).stdout.trim()) as { path: string; storagePath: string };
      expect(await fileRow(defGitBanked.storagePath)).toMatchObject({ source_id: 'default', page_id: null, page_slug: defGitSlug });

      writeFileSync(defGitFile, 'source-b hijack default git');
      expect((await catchOpError(() => runFilesQuiet(engine, ['upload-raw', defGitFile, '--page', defGitSlug, '--source', srcB])))?.code).toBe('invalid_params');
      expect(await fileRow(defGitBanked.storagePath)).toMatchObject({ source_id: 'default', page_id: null, content_hash: `sha256:${sha256('default git memo')}` });

      // 3. Legacy 'default' non-git unbound row: remote caller on source-b is refused without leaking 'default',
      //    while trusted local caller on source-b can still adopt it.
      const legacySlug = `notes/xsrc-legacy-${tag}`;
      await engine.putPage(legacySlug, { type: 'note', title: 'SrcBLegacy', compiled_truth: 'body', timeline: '' }, { sourceId: srcB });
      const srcBLegacyId = await pageId(legacySlug, srcB);
      const legacyKey = `${legacySlug}/legacy-${tag}.txt`;
      mkdirSync(join(storageDir, legacySlug), { recursive: true });
      writeFileSync(join(storageDir, legacyKey), 'legacy default bytes');
      await engine.executeRaw(
        `INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash, size_bytes, metadata)
         VALUES ('default', $1, NULL, $2, $3, $4, 20, '{"storage":"local"}'::jsonb)`,
        [legacySlug, `legacy-${tag}.txt`, legacyKey, sha256('legacy default bytes')],
      );
      const legacyFile = join(cwdFixtureDir, `legacy-${tag}.txt`);
      writeFileSync(legacyFile, 'remote source-b takeover');
      const remLegacyErr = await catchOpError(() => operationsByName.file_upload!.handler(ctxFor(true, srcB), { path: legacyFile, page_slug: legacySlug }));
      expect(remLegacyErr?.code).toBe('invalid_params');
      expect(remLegacyErr?.message).not.toContain('default');
      expect(readFileSync(join(storageDir, legacyKey), 'utf8')).toBe('legacy default bytes');
      expect(srcBLegacyId).not.toBeNull();
      expect(await claimUnboundFileOwner(engine, {
        storagePath: legacyKey,
        sourceId: srcB,
        targetPageId: srcBLegacyId!,
        pageSlug: legacySlug,
        filename: `legacy-${tag}.txt`,
        allowLegacyDefaultAdopt: false,
      })).toBe(false);

      writeFileSync(legacyFile, 'local source-b adopted bytes');
      await operationsByName.file_upload!.handler(ctxFor(false, srcB), { path: legacyFile, page_slug: legacySlug });
      expect(await fileRow(legacyKey)).toMatchObject({ source_id: srcB, page_id: srcBLegacyId, content_hash: sha256('local source-b adopted bytes') });
      expect(readFileSync(join(storageDir, legacyKey), 'utf8')).toBe('local source-b adopted bytes');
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
        if (req.method === 'POST') captured.sbUpsert = req.headers.get('x-upsert');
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
