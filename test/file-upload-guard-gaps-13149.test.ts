/**
 * Regression suite for #13149: closes the four attachment ownership guard and
 * fallback gaps left after #13008:
 *   1. `gbrain files sync` respects the ownership guard (blocks renamed/soft-deleted/cross-source overwrites, sets exit 1).
 *   2. Exclusive writes on local disk (`LocalStorage.uploadFile(exclusive)` & `atomicCopyFileSync(exclusive)`)
 *      fall back safely to `O_CREAT | O_EXCL` when `link(2)` hard links are unsupported (`EPERM`/`ENOTSUP`/`ENOSYS`).
 *   3. S3 exclusive writes (single-part & multipart) fall back when a store returns `501 NotImplemented` to `If-None-Match: *`,
 *      ONLY after `HEAD` confirmed 404 absence (failing closed when `HEAD` returns 403).
 *   4. An orphan stored object with no `files` row accepts re-upload of its own identical bytes across
 *      `file_upload`, `files upload`, `files upload-raw` (cloud + git-storage), and `files sync`,
 *      while still refusing mismatched bytes and never deleting the orphan on a DB error.
 *
 * Synthetic test fixtures only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { OperationError, operationsByName } from '../src/core/operations.ts';
import { runFiles } from '../src/commands/files.ts';
import { atomicCopyFileSync } from '../src/core/atomic-write.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { LocalStorage } from '../src/core/storage/local.ts';
import { isStorageAlreadyExistsError } from '../src/core/storage.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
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

async function runFilesCaptured(engine: BrainEngine, args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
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
  return { stdout: logs.join('\n'), stderr: errs.join('\n'), exitCode: currentExitCode() };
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

/**
 * Runs `other` once in full between the moment an upload in `work` has stored its object and the moment it records its row.
 * The row is written under the lock of its path (#13224), so no second upload can commit in the middle of that statement.
 */
async function withConcurrentUpload<T>(engine: BrainEngine, stored: () => boolean, other: () => Promise<void>, work: () => Promise<T>): Promise<T> {
  const orig = engine.transaction;
  let ran = false;
  engine.transaction = async function (this: BrainEngine, run: never) {
    if (!ran && stored()) { ran = true; await other(); }
    return orig.call(this, run);
  } as BrainEngine['transaction'];
  try {
    return await work();
  } finally {
    delete (engine as Partial<BrainEngine>).transaction;
  }
}

/** Synthetic S3 stand-in that rejects If-None-Match with 501 NotImplemented on PutObject and CompleteMultipartUpload. */
function startS3WithoutIfNoneMatch(opts: { missingHeadStatus: 404 | 403; preserveMultipartMetadata?: boolean }) {
  const objects = new Map<string, { body: Buffer; meta: Record<string, string> }>();
  const multipartUploads = new Map<string, { meta: Record<string, string>; parts: Map<number, Buffer> }>();
  let uploadSeq = 0;
  let putAttemptCount = 0;
  let getAttemptCount = 0;
  const xml = (body: string, status = 200) =>
    new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, {
      status,
      headers: { 'content-type': 'application/xml' },
    });
  const md5Etag = (buf: Buffer) => `"${createHash('md5').update(buf).digest('hex')}"`;

  const server = Bun.serve({
    port: 0,
    maxRequestBodySize: 64 * 1024 * 1024,
    async fetch(req) {
      const url = new URL(req.url);
      const key = decodeURIComponent(url.pathname).replace(/^\/bucket\//, '');
      const existing = objects.get(key);
      const objectHeaders = (entry: { body: Buffer; meta: Record<string, string> }) => ({
        etag: md5Etag(entry.body),
        'content-length': String(entry.body.length),
        ...entry.meta,
      });

      if (req.method === 'HEAD') {
        if (opts.missingHeadStatus === 403) return new Response(null, { status: 403 });
        return existing ? new Response(null, { headers: objectHeaders(existing) }) : new Response(null, { status: 404 });
      }
      if (req.method === 'GET') {
        getAttemptCount++;
        return existing
          ? new Response(new Uint8Array(existing.body), { headers: objectHeaders(existing) })
          : xml('<Error><Code>NoSuchKey</Code><Message>Not found</Message></Error>', 404);
      }
      if (req.method === 'DELETE') {
        const uploadId = url.searchParams.get('uploadId');
        if (uploadId) {
          multipartUploads.delete(uploadId);
          return new Response(null, { status: 204 });
        }
        objects.delete(key);
        return new Response(null, { status: 204 });
      }
      if (req.method === 'POST' && url.searchParams.has('uploads')) {
        const id = `u-${++uploadSeq}`;
        const meta = Object.fromEntries([...req.headers].filter(([k]) => k.startsWith('x-amz-meta-')));
        multipartUploads.set(id, { meta, parts: new Map() });
        return xml(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
      }

      const body = Buffer.from(await req.arrayBuffer());
      if (req.method === 'PUT' && url.searchParams.has('partNumber')) {
        const uploadId = url.searchParams.get('uploadId')!;
        const partNumber = Number(url.searchParams.get('partNumber'));
        const mp = multipartUploads.get(uploadId);
        if (!mp) return xml('<Error><Code>NoSuchUpload</Code></Error>', 404);
        mp.parts.set(partNumber, body);
        return new Response(null, { headers: { etag: md5Etag(body) } });
      }
      if (req.headers.has('if-none-match')) {
        return xml(
          '<Error><Code>NotImplemented</Code><Message>A header you provided implies functionality that is not implemented</Message></Error>',
          501,
        );
      }
      if (req.method === 'POST' && url.searchParams.has('uploadId')) {
        const uploadId = url.searchParams.get('uploadId')!;
        const mp = multipartUploads.get(uploadId);
        if (!mp) return xml('<Error><Code>NoSuchUpload</Code></Error>', 404);
        const joined = Buffer.concat([...mp.parts.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b));
        objects.set(key, { body: joined, meta: opts.preserveMultipartMetadata ? mp.meta : {} });
        multipartUploads.delete(uploadId);
        return xml(`<CompleteMultipartUploadResult><ETag>${md5Etag(joined)}</ETag></CompleteMultipartUploadResult>`);
      }
      if (req.method === 'PUT') {
        putAttemptCount++;
        const meta = Object.fromEntries([...req.headers].filter(([k]) => k.startsWith('x-amz-meta-')));
        objects.set(key, { body, meta });
        return new Response(null, { headers: { etag: md5Etag(body) } });
      }
      return new Response(null, { status: 405 });
    },
  });

  return {
    objects,
    getPutAttempts: () => putAttemptCount,
    getGetAttempts: () => getAttemptCount,
    stop: () => server.stop(true),
    storageConfig: {
      backend: 's3' as const,
      bucket: 'bucket',
      region: 'us-east-1',
      endpoint: `http://127.0.0.1:${server.port}`,
      accessKeyId: 'test-key',
      secretAccessKey: 'test-secret',
    },
  };
}

for (const backend of testBackends()) {
  describe(`#13149 attachment guard gaps & fallbacks (${backend})`, () => {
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
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('notes', 'notes') ON CONFLICT (id) DO NOTHING`);
      workDir = mkdtempSync(join(tmpdir(), `gbrain-13149-${backend}-`));
      homeDir = join(workDir, 'home');
      storageDir = join(workDir, 'storage');
      repoDir = join(workDir, 'brain-repo');
      cwdFixtureDir = mkdtempSync(join(process.cwd(), `.gb-13149-${backend}-`));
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

    beforeEach(() => {
      _resetCliExitVerdictForTests();
      process.exitCode = 0;
    });

    afterEach(() => {
      _resetCliExitVerdictForTests();
      process.exitCode = 0;
    });

    const localStorageCfg = () => ({ backend: 'local' as const, bucket: 'test-bucket', localPath: storageDir });
    const env = () => ({ GBRAIN_HOME: homeDir, GBRAIN_INTERACTIVE: '0', CI: '1', GBRAIN_SOURCE: undefined });
    const ctxFor = (remote: boolean, storage: object = localStorageCfg(), sourceId = 'default') => ({
      engine,
      config: { engine: backend, storage },
      logger: { info() {}, warn() {}, error() {} },
      dryRun: false,
      remote,
      sourceId,
    }) as never;

    const makePage = (slug: string, sourceId = 'default') =>
      engine.putPage(slug, { type: 'person', title: slug, compiled_truth: 'Synthetic body.', timeline: '' }, { sourceId });

    const writeTempInput = (dirBase: string, rel: string, bytes: string | Buffer) => {
      const full = join(dirBase, rel);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, bytes);
      return full;
    };

    const fileRow = async (storagePath: string) => {
      const rows = await engine.executeRaw<Record<string, unknown>>(
        'SELECT source_id, page_slug, page_id, filename, storage_path, content_hash, size_bytes FROM files WHERE storage_path = $1',
        [storagePath],
      );
      return rows[0] ?? null;
    };

    test('Gap 1: files sync refuses to overwrite renamed or soft-deleted page attachments and exits 1', () => withEnv(env(), async () => {
      const tag = randomUUID().slice(0, 8);
      const oldSlug = `people/alice-example-${tag}`;
      const newSlug = `people/alice-renamed-${tag}`;
      const softSlug = `people/alice-soft-${tag}`;
      const freshSlug = `people/alice-fresh-${tag}`;
      await makePage(oldSlug);
      await makePage(softSlug);
      await makePage(freshSlug);

      const inDir = join(workDir, `sync-orig-${tag}`);
      const origContract = writeTempInput(inDir, 'contract.pdf', 'original alice-example contract');
      const origSoft = writeTempInput(inDir, 'memo.pdf', 'soft-deleted page memo');
      await operationsByName.file_upload!.handler(ctxFor(false), { path: origContract, page_slug: oldSlug });
      await operationsByName.file_upload!.handler(ctxFor(false), { path: origSoft, page_slug: softSlug });

      await engine.updateSlug(oldSlug, newSlug, { sourceId: 'default' });
      await engine.softDeletePage(softSlug, { sourceId: 'default' });

      const syncDir = join(workDir, `sync-dir-${tag}`);
      writeTempInput(syncDir, `${oldSlug}/contract.pdf`, 'overwriting contract bytes');
      writeTempInput(syncDir, `${softSlug}/memo.pdf`, 'overwriting soft-deleted bytes');
      writeTempInput(syncDir, `${freshSlug}/ok.pdf`, 'fresh sibling attachment');

      const res = await runFilesCaptured(engine, ['sync', syncDir]);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain(`CONFLICT ${oldSlug}/contract.pdf`);
      expect(res.stderr).toContain(`CONFLICT ${softSlug}/memo.pdf`);
      expect(res.stdout).toContain('1 uploaded');

      // Renamed page's bytes and files row are completely untouched
      expect(readFileSync(join(storageDir, `${oldSlug}/contract.pdf`), 'utf8')).toBe('original alice-example contract');
      expect(await fileRow(`${oldSlug}/contract.pdf`)).toMatchObject({
        page_slug: newSlug,
        content_hash: sha256('original alice-example contract'),
      });
      // Soft-deleted page's bytes and files row are untouched
      expect(readFileSync(join(storageDir, `${softSlug}/memo.pdf`), 'utf8')).toBe('soft-deleted page memo');
      expect(await fileRow(`${softSlug}/memo.pdf`)).toMatchObject({
        page_slug: softSlug,
        content_hash: sha256('soft-deleted page memo'),
      });
      // Non-conflicting sibling in the same directory still uploaded
      expect(readFileSync(join(storageDir, `${freshSlug}/ok.pdf`), 'utf8')).toBe('fresh sibling attachment');

      // Identical bytes targeting the renamed page's old slug are ALSO refused (not quietly skipped)
      _resetCliExitVerdictForTests();
      const sameBytesDir = join(workDir, `sync-same-${tag}`);
      writeTempInput(sameBytesDir, `${oldSlug}/contract.pdf`, 'original alice-example contract');
      const sameRes = await runFilesCaptured(engine, ['sync', sameBytesDir]);
      expect(sameRes.exitCode).toBe(1);
      expect(sameRes.stderr).toContain(`CONFLICT ${oldSlug}/contract.pdf`);
    }), 60_000);

    test('Gap 1 control: files sync updates an active page attachment in default or another source and blocks cross-source conflicts', () => withEnv(env(), async () => {
      const tag = randomUUID().slice(0, 8);
      const notesSlug = `people/heidi-example-${tag}`;
      await makePage(notesSlug, 'notes');

      const v1 = writeTempInput(join(workDir, `heidi-v1-${tag}`), 'cv.pdf', 'cv version 1');
      await operationsByName.file_upload!.handler(ctxFor(false, localStorageCfg(), 'notes'), { path: v1, page_slug: notesSlug });

      // Without --source, sync finds the unique active page in 'notes'. Nothing says the uploaded file came from this folder,
      // so it is kept (#14055) until --yes says to update it
      const syncDir = join(workDir, `heidi-sync-${tag}`);
      writeTempInput(syncDir, `${notesSlug}/cv.pdf`, 'cv version 2');
      expect((await runFilesCaptured(engine, ['sync', syncDir])).exitCode).toBe(1);
      expect(readFileSync(join(storageDir, `${notesSlug}/cv.pdf`), 'utf8')).toBe('cv version 1');
      _resetCliExitVerdictForTests();
      process.exitCode = 0;
      const okRes = await runFilesCaptured(engine, ['sync', syncDir, '--yes']);
      expect(okRes.exitCode).toBe(0);
      expect(okRes.stdout).toContain('1 uploaded');
      expect(readFileSync(join(storageDir, `${notesSlug}/cv.pdf`), 'utf8')).toBe('cv version 2');
      expect(await fileRow(`${notesSlug}/cv.pdf`)).toMatchObject({
        source_id: 'notes',
        page_slug: notesSlug,
        content_hash: sha256('cv version 2'),
      });

      // With explicit --source default, sync refuses to touch 'notes' attachment
      _resetCliExitVerdictForTests();
      process.exitCode = 0;
      const crossDir = join(workDir, `heidi-cross-${tag}`);
      writeTempInput(crossDir, `${notesSlug}/cv.pdf`, 'cross-source clobber');
      const crossRes = await runFilesCaptured(engine, ['sync', crossDir, '--source', 'default']);
      expect(crossRes.exitCode).toBe(1);
      expect(crossRes.stderr).toContain(`CONFLICT ${notesSlug}/cv.pdf`);
      expect(readFileSync(join(storageDir, `${notesSlug}/cv.pdf`), 'utf8')).toBe('cv version 2');

      // When sources.default pins 'default' (brain_default tier) and 'default' has NO active page at
      // notesSlug, sync MUST NOT fall back to 'notes' or overwrite 'notes' attachment
      await engine.setConfig('sources.default', 'default');
      try {
        _resetCliExitVerdictForTests();
        process.exitCode = 0;
        const pinnedDefaultRes = await runFilesCaptured(engine, ['sync', crossDir]);
        expect(pinnedDefaultRes.exitCode).toBe(1);
        expect(pinnedDefaultRes.stderr).toContain(`CONFLICT ${notesSlug}/cv.pdf`);
        expect(readFileSync(join(storageDir, `${notesSlug}/cv.pdf`), 'utf8')).toBe('cv version 2');
      } finally {
        await engine.setConfig('sources.default', '');
      }

      // An archived (72h-recoverable) source keeps pages.deleted_at NULL; unpinned seed_default sync
      // must ignore archived sources and refuse to overwrite their stored attachments.
      const archSource = `arch-${tag}`;
      const archSlug = `people/leah-example-${tag}`;
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [archSource, 'Archived Source']);
      await makePage(archSlug, archSource);
      const archV1 = writeTempInput(join(workDir, `leah-v1-${tag}`), 'cv.pdf', 'archived source original cv');
      await operationsByName.file_upload!.handler(ctxFor(false, localStorageCfg(), archSource), { path: archV1, page_slug: archSlug });
      await engine.executeRaw(`UPDATE sources SET archived = true, archived_at = now() WHERE id = $1`, [archSource]);
      _resetCliExitVerdictForTests();
      process.exitCode = 0;
      const archSyncDir = join(workDir, `leah-sync-${tag}`);
      writeTempInput(archSyncDir, `${archSlug}/cv.pdf`, 'clobber archived source');
      const archRes = await runFilesCaptured(engine, ['sync', archSyncDir]);
      expect(archRes.exitCode).toBe(1);
      expect(archRes.stderr).toContain(`CONFLICT ${archSlug}/cv.pdf`);
      expect(readFileSync(join(storageDir, `${archSlug}/cv.pdf`), 'utf8')).toBe('archived source original cv');
      expect(await fileRow(`${archSlug}/cv.pdf`)).toMatchObject({
        source_id: archSource,
        content_hash: sha256('archived source original cv'),
      });

      // When BOTH 'default' and 'notes' have a page at the same slug and 'notes' owns the key,
      // an unpinned sync targets 'default' and refuses to clobber 'notes'
      await makePage(notesSlug, 'default');
      _resetCliExitVerdictForTests();
      process.exitCode = 0;
      const bothRes = await runFilesCaptured(engine, ['sync', crossDir]);
      expect(bothRes.exitCode).toBe(1);
      expect(bothRes.stderr).toContain(`CONFLICT ${notesSlug}/cv.pdf`);
      expect(readFileSync(join(storageDir, `${notesSlug}/cv.pdf`), 'utf8')).toBe('cv version 2');
    }), 60_000);

    test('Gap 2: non-hardlink filesystem fallback succeeds on first upload and still blocks overwrites with no staging leftovers', () => withEnv(env(), async () => {
      const tag = randomUUID().slice(0, 8);
      const slug = `people/grace-example-${tag}`;
      await makePage(slug);

      const realLink = fs.linkSync;
      const linkSpy = spyOn(fs, 'linkSync').mockImplementation((from, to) => {
        const destStr = String(to);
        if (destStr.startsWith(storageDir) || destStr.startsWith(repoDir) || destStr.startsWith(workDir)) {
          throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' });
        }
        return realLink(from, to);
      });

      try {
        const cvPath = writeTempInput(join(cwdFixtureDir, `g2-${tag}`), 'cv.pdf', 'grace-example cv');
        const uploaded = await operationsByName.file_upload!.handler(ctxFor(false), { path: cvPath, page_slug: slug });
        expect((uploaded as { status: string }).status).toBe('uploaded');
        expect(readFileSync(join(storageDir, `${slug}/cv.pdf`), 'utf8')).toBe('grace-example cv');

        // Pre-existing untracked object with DIFFERENT bytes must still be refused without overwriting
        const takenKey = `${slug}/id.pdf`;
        writeFileSync(join(storageDir, takenKey), 'existing non-grace bytes');
        const idPath = writeTempInput(join(cwdFixtureDir, `g2-id-${tag}`), 'id.pdf', 'incoming grace id');
        const err = await catchOpError(() => operationsByName.file_upload!.handler(ctxFor(false), { path: idPath, page_slug: slug }));
        expect(err?.code).toBe('invalid_params');
        expect(err?.message).toContain('already exists');
        expect(readFileSync(join(storageDir, takenKey), 'utf8')).toBe('existing non-grace bytes');
        expect(readdirSync(join(storageDir, slug)).sort()).toEqual(['cv.pdf', 'id.pdf']);

        // atomicCopyFileSync(exclusive: true) (used by files upload-raw git lane) falls back cleanly too
        const briefSrc = writeTempInput(join(workDir, `g2-copy-${tag}`), 'brief.pdf', 'brief v1');
        const briefDest = join(workDir, `g2-dest-${tag}`, 'brief.pdf');
        mkdirSync(join(workDir, `g2-dest-${tag}`), { recursive: true });
        atomicCopyFileSync(briefSrc, briefDest, { exclusive: true });
        expect(readFileSync(briefDest, 'utf8')).toBe('brief v1');

        const briefV2 = writeTempInput(join(workDir, `g2-copy2-${tag}`), 'brief.pdf', 'brief v2');
        let copyErr: unknown;
        try {
          atomicCopyFileSync(briefV2, briefDest, { exclusive: true });
        } catch (e) {
          copyErr = e;
        }
        expect(isStorageAlreadyExistsError(copyErr)).toBe(true);
        expect(readFileSync(briefDest, 'utf8')).toBe('brief v1');
        expect(readdirSync(join(workDir, `g2-dest-${tag}`))).toEqual(['brief.pdf']);

        // Also check ENOTSUP via LocalStorage.uploadFile directly
        linkSpy.mockImplementation((from, to) => {
          if (String(to).startsWith(storageDir)) {
            throw Object.assign(new Error('ENOTSUP: operation not supported, link'), { code: 'ENOTSUP' });
          }
          return realLink(from, to);
        });
        const localBackend = new LocalStorage(storageDir);
        const notesFile = writeTempInput(join(workDir, `g2-enotsup-${tag}`), 'notes.txt', 'enotsup payload');
        await localBackend.uploadFile(`${slug}/notes.txt`, notesFile, 'text/plain', sha256('enotsup payload'), { exclusive: true });
        expect(readFileSync(join(storageDir, `${slug}/notes.txt`), 'utf8')).toBe('enotsup payload');
        await expect(
          localBackend.uploadFile(`${slug}/notes.txt`, notesFile, 'text/plain', sha256('enotsup payload'), { exclusive: true }),
        ).rejects.toThrow(/already exists/i);

        // Concurrent exclusive fallback uploads: exactly one wins, others get StorageAlreadyExistsError
        const raceInputs = Array.from({ length: 6 }, (_, i) =>
          writeTempInput(join(workDir, `g2-race-${tag}-${i}`), 'race.bin', `racer-${i}`),
        );
        const raceResults = await Promise.allSettled(
          raceInputs.map((p, i) => localBackend.uploadFile(`${slug}/race.bin`, p, 'application/octet-stream', sha256(`racer-${i}`), { exclusive: true })),
        );
        const raceWinners = raceResults.filter(r => r.status === 'fulfilled');
        const raceLosers = raceResults.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
        expect(raceWinners.length).toBe(1);
        expect(raceLosers.length).toBe(5);
        for (const loser of raceLosers) expect(isStorageAlreadyExistsError(loser.reason)).toBe(true);
        expect(readdirSync(join(storageDir, slug)).filter(name => name.includes('.partial'))).toEqual([]);
      } finally {
        linkSpy.mockRestore();
      }
    }), 60_000);

    test('Gap 3: S3 store returning 501 to If-None-Match succeeds for single-part and multipart when HEAD confirms 404, and blocks taken keys', () => withEnv(env(), async () => {
      const tag = randomUUID().slice(0, 8);
      const slug = `people/frank-example-${tag}`;
      await makePage(slug);
      const s3 = startS3WithoutIfNoneMatch({ missingHeadStatus: 404 });

      try {
        const cvPath = writeTempInput(join(cwdFixtureDir, `g3-s3-${tag}`), 'cv.pdf', 'frank-example cv');
        const singleRes = await operationsByName.file_upload!.handler(ctxFor(false, s3.storageConfig), { path: cvPath, page_slug: slug });
        expect((singleRes as { status: string }).status).toBe('uploaded');
        expect(s3.objects.get(`${slug}/cv.pdf`)?.body.toString('utf8')).toBe('frank-example cv');
        expect(await fileRow(`${slug}/cv.pdf`)).toMatchObject({ page_slug: slug, filename: 'cv.pdf' });

        // Multipart upload (>16 MiB) on 501-returning store
        const videoBytes = Buffer.alloc(17 * 1024 * 1024, 0x66);
        const videoPath = writeTempInput(join(cwdFixtureDir, `g3-mp-${tag}`), 'talk.mp4', videoBytes);
        const mpRes = await operationsByName.file_upload!.handler(ctxFor(false, s3.storageConfig), { path: videoPath, page_slug: slug });
        expect((mpRes as { status: string }).status).toBe('uploaded');
        expect(s3.objects.get(`${slug}/talk.mp4`)?.body.equals(videoBytes)).toBe(true);
        expect(s3.getGetAttempts()).toBe(0);

        // Taken key with different bytes is refused without overwriting
        s3.objects.set(`${slug}/id.pdf`, { body: Buffer.from('not frank'), meta: {} });
        const idPath = writeTempInput(join(cwdFixtureDir, `g3-taken-${tag}`), 'id.pdf', 'frank id');
        const takenErr = await catchOpError(() =>
          operationsByName.file_upload!.handler(ctxFor(false, s3.storageConfig), { path: idPath, page_slug: slug }),
        );
        expect(takenErr?.code).toBe('invalid_params');
        expect(takenErr?.message).toContain('already exists');
        expect(s3.objects.get(`${slug}/id.pdf`)?.body.toString('utf8')).toBe('not frank');
      } finally {
        s3.stop();
      }
    }), 60_000);

    test('Gap 3 control: S3 store returning 403 to HEAD and 501 to If-None-Match fails closed without writing', () => withEnv(env(), async () => {
      const tag = randomUUID().slice(0, 8);
      const slug = `people/ivan-example-${tag}`;
      await makePage(slug);
      const s3 = startS3WithoutIfNoneMatch({ missingHeadStatus: 403 });

      try {
        s3.objects.set(`${slug}/id.pdf`, { body: Buffer.from('existing opaque object'), meta: {} });
        const idPath = writeTempInput(join(cwdFixtureDir, `g3-403-${tag}`), 'id.pdf', 'ivan overwrite attempt');
        const err = await catchOpError(() =>
          operationsByName.file_upload!.handler(ctxFor(false, s3.storageConfig), { path: idPath, page_slug: slug }),
        );
        expect(err?.code).toBe('storage_error');
        expect(err?.message).toContain('Upload failed');
        expect(s3.getPutAttempts()).toBe(0);
        expect(s3.objects.get(`${slug}/id.pdf`)?.body.toString('utf8')).toBe('existing opaque object');
        expect(await fileRow(`${slug}/id.pdf`)).toBeNull();

        // Multipart (>16 MiB) also fails closed when HEAD returns 403 and CompleteMultipartUpload returns 501
        const bigKey = `${slug}/big.mp4`;
        s3.objects.set(bigKey, { body: Buffer.from('existing opaque video'), meta: {} });
        const bigFile = writeTempInput(join(cwdFixtureDir, `g3-403-mp-${tag}`), 'big.mp4', Buffer.alloc(17 * 1024 * 1024, 0x7a));
        const mpErr = await catchOpError(() =>
          operationsByName.file_upload!.handler(ctxFor(false, s3.storageConfig), { path: bigFile, page_slug: slug }),
        );
        expect(mpErr?.code).toBe('storage_error');
        expect(s3.objects.get(bigKey)?.body.toString('utf8')).toBe('existing opaque video');
        expect(await fileRow(bigKey)).toBeNull();
      } finally {
        s3.stop();
      }
    }), 60_000);

    test('Gap 4: orphan stored object accepts identical-bytes re-upload across all entrypoints, refuses different bytes, and survives DB errors', () => withEnv(env(), async () => {
      const tag = randomUUID().slice(0, 8);

      // 1. file_upload (local & remote=true)
      for (const isRemote of [false, true]) {
        const slug = `people/bob-example-${isRemote ? 'rem' : 'loc'}-${tag}`;
        await makePage(slug);
        const bytes = `bob-example payload ${isRemote}`;
        const key = `${slug}/cv.pdf`;
        mkdirSync(join(storageDir, slug), { recursive: true });
        writeFileSync(join(storageDir, key), bytes);

        // Mismatched bytes refused
        const wrongFile = writeTempInput(join(cwdFixtureDir, `g4-wrong-${isRemote}-${tag}`), 'cv.pdf', 'different bytes');
        const wrongErr = await catchOpError(() =>
          operationsByName.file_upload!.handler(ctxFor(isRemote), { path: wrongFile, page_slug: slug }),
        );
        expect(wrongErr?.code).toBe('invalid_params');
        expect(readFileSync(join(storageDir, key), 'utf8')).toBe(bytes);
        expect(await fileRow(key)).toBeNull();

        // DB failure while adopting orphan must NOT delete the pre-existing orphan object
        const rightFile = writeTempInput(join(cwdFixtureDir, `g4-right-${isRemote}-${tag}`), 'cv.pdf', bytes);
        await withExecuteRawHook(
          engine,
          async (next, sql, params, opts) => {
            if (sql.includes('INSERT INTO files') && params?.includes(key)) {
              throw new Error('simulated db error on orphan adopt');
            }
            return next(sql, params, opts);
          },
          async () => {
            await expect(
              operationsByName.file_upload!.handler(ctxFor(isRemote), { path: rightFile, page_slug: slug }),
            ).rejects.toThrow('simulated db error on orphan adopt');
          },
        );
        expect(existsSync(join(storageDir, key))).toBe(true);
        expect(readFileSync(join(storageDir, key), 'utf8')).toBe(bytes);

        // Identical bytes succeed and restore the files row
        const res = await operationsByName.file_upload!.handler(ctxFor(isRemote), { path: rightFile, page_slug: slug });
        expect((res as { status: string }).status).toBe('uploaded');
        expect(await fileRow(key)).toMatchObject({ page_slug: slug, content_hash: sha256(bytes) });
      }

      // 2. gbrain files upload
      const uploadSlug = `people/carol-example-${tag}`;
      await makePage(uploadSlug);
      const carolBytes = 'carol-example orphan bytes';
      const carolKey = `${uploadSlug}/doc.pdf`;
      mkdirSync(join(storageDir, uploadSlug), { recursive: true });
      writeFileSync(join(storageDir, carolKey), carolBytes);
      const carolWrong = writeTempInput(join(workDir, `g4-carol-w-${tag}`), 'doc.pdf', 'carol wrong');
      expect((await catchOpError(() => runFilesCaptured(engine, ['upload', carolWrong, '--page', uploadSlug])))?.code).toBe('invalid_params');
      const carolRight = writeTempInput(join(workDir, `g4-carol-r-${tag}`), 'doc.pdf', carolBytes);
      const carolRes = await runFilesCaptured(engine, ['upload', carolRight, '--page', uploadSlug]);
      expect(carolRes.stdout).toContain(`Uploaded: ${carolKey}`);
      expect(await fileRow(carolKey)).toMatchObject({ page_slug: uploadSlug, content_hash: sha256(carolBytes) });

      // 3. gbrain files upload-raw (cloud lane: binary image)
      const rawCloudSlug = `people/dave-example-${tag}`;
      await makePage(rawCloudSlug);
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x42, 0x43]);
      const rawCloudKey = `${rawCloudSlug}/photo.png`;
      mkdirSync(join(storageDir, rawCloudSlug), { recursive: true });
      writeFileSync(join(storageDir, rawCloudKey), pngBytes);
      const wrongPng = writeTempInput(join(workDir, `g4-dave-w-${tag}`), 'photo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x99]));
      expect((await catchOpError(() => runFilesCaptured(engine, ['upload-raw', wrongPng, '--page', rawCloudSlug])))?.code).toBe('invalid_params');
      expect(existsSync(wrongPng + '.redirect.yaml')).toBe(false);
      const rightPng = writeTempInput(join(workDir, `g4-dave-r-${tag}`), 'photo.png', pngBytes);
      const rawCloudRes = await runFilesCaptured(engine, ['upload-raw', rightPng, '--page', rawCloudSlug]);
      expect(JSON.parse(rawCloudRes.stdout).success).toBe(true);
      expect(existsSync(rightPng + '.redirect.yaml')).toBe(true);
      expect(await fileRow(rawCloudKey)).toMatchObject({ page_slug: rawCloudSlug, content_hash: `sha256:${sha256(pngBytes)}` });

      // 4. gbrain files upload-raw (git-storage lane: small PDF)
      const rawGitSlug = `notes/erin-example-${tag}`;
      await makePage(rawGitSlug);
      const gitBytes = 'erin-example git pdf bytes';
      const gitDestDir = join(repoDir, 'notes', '.raw', `erin-example-${tag}`);
      mkdirSync(gitDestDir, { recursive: true });
      const gitDest = join(gitDestDir, 'notes.pdf');
      writeFileSync(gitDest, gitBytes);
      const wrongGit = writeTempInput(join(workDir, `g4-erin-w-${tag}`), 'notes.pdf', 'wrong git bytes');
      expect((await catchOpError(() => runFilesCaptured(engine, ['upload-raw', wrongGit, '--page', rawGitSlug])))?.code).toBe('invalid_params');
      expect(readFileSync(gitDest, 'utf8')).toBe(gitBytes);
      const rightGit = writeTempInput(join(workDir, `g4-erin-r-${tag}`), 'notes.pdf', gitBytes);
      const gitStoragePath = `notes/.raw/erin-example-${tag}/notes.pdf`;
      await withExecuteRawHook(
        engine,
        async (next, sql, params, opts) => {
          if (sql.includes('INSERT INTO files') && params?.includes(gitStoragePath)) {
            throw new Error('simulated db error on git orphan adopt');
          }
          return next(sql, params, opts);
        },
        async () => {
          await expect(runFilesCaptured(engine, ['upload-raw', rightGit, '--page', rawGitSlug])).rejects.toThrow(
            'simulated db error on git orphan adopt',
          );
        },
      );
      expect(existsSync(gitDest)).toBe(true);
      expect(readFileSync(gitDest, 'utf8')).toBe(gitBytes);

      const rawGitRes = await runFilesCaptured(engine, ['upload-raw', rightGit, '--page', rawGitSlug]);
      expect(JSON.parse(rawGitRes.stdout).success).toBe(true);
      expect(await fileRow(`notes/.raw/erin-example-${tag}/notes.pdf`)).toMatchObject({
        page_slug: rawGitSlug,
        content_hash: `sha256:${sha256(gitBytes)}`,
      });

      // 5. gbrain files sync with orphan identical vs mismatched bytes
      const syncOrphanSlug = `people/fiona-example-${tag}`;
      await makePage(syncOrphanSlug);
      const fionaBytes = 'fiona-example orphan sync bytes';
      const fionaKey = `${syncOrphanSlug}/brief.pdf`;
      mkdirSync(join(storageDir, syncOrphanSlug), { recursive: true });
      writeFileSync(join(storageDir, fionaKey), fionaBytes);

      const syncMismatchDir = join(workDir, `g4-sync-w-${tag}`);
      writeTempInput(syncMismatchDir, fionaKey, 'fiona mismatch');
      const syncMismatch = await runFilesCaptured(engine, ['sync', syncMismatchDir]);
      expect(syncMismatch.exitCode).toBe(1);
      expect(syncMismatch.stderr).toContain(`CONFLICT ${fionaKey}`);
      expect(readFileSync(join(storageDir, fionaKey), 'utf8')).toBe(fionaBytes);
      expect(await fileRow(fionaKey)).toBeNull();

      _resetCliExitVerdictForTests();
      const syncMatchDir = join(workDir, `g4-sync-r-${tag}`);
      writeTempInput(syncMatchDir, fionaKey, fionaBytes);
      const syncMatch = await runFilesCaptured(engine, ['sync', syncMatchDir]);
      expect(syncMatch.exitCode).toBe(0);
      expect(syncMatch.stdout).toContain('1 uploaded');
      expect(await fileRow(fionaKey)).toMatchObject({ page_slug: syncOrphanSlug, content_hash: sha256(fionaBytes) });
    }), 60_000);

    test('Gap 4 rollback safety: creator DB error never deletes bytes committed by a concurrent identical-bytes adopter', () => withEnv(env(), async () => {
      const tag = randomUUID().slice(0, 8);

      // Case 1: Creator A creates a new exclusive object, concurrent adopter B commits the files row
      // before A's DB insert fails — A's rollback must NOT delete B's committed object.
      const slugAdopted = `people/iris-example-${tag}`;
      await makePage(slugAdopted);
      const adoptedKey = `${slugAdopted}/deck.pdf`;
      const adoptedBytes = 'iris-example shared deck bytes';
      const creatorFile = writeTempInput(join(cwdFixtureDir, `rb-adopt-a-${tag}`), 'deck.pdf', adoptedBytes);
      const adopterFile = writeTempInput(join(cwdFixtureDir, `rb-adopt-b-${tag}`), 'deck.pdf', adoptedBytes);

      let injectedConcurrentAdopt = false;
      await withExecuteRawHook(
        engine,
        async (next, sql, params, opts) => {
          if (injectedConcurrentAdopt && sql.includes('INSERT INTO files') && params?.includes(adoptedKey)) {
            throw new Error('simulated creator DB failure after concurrent adopt');
          }
          return next(sql, params, opts);
        },
        () => withConcurrentUpload(engine, () => existsSync(join(storageDir, adoptedKey)), async () => {
          const bRes = await operationsByName.file_upload!.handler(ctxFor(false), {
            path: adopterFile,
            page_slug: slugAdopted,
          });
          expect((bRes as { status: string }).status).toBe('uploaded');
          injectedConcurrentAdopt = true;
        }, async () => {
          await expect(
            operationsByName.file_upload!.handler(ctxFor(false), { path: creatorFile, page_slug: slugAdopted }),
          ).rejects.toThrow('simulated creator DB failure after concurrent adopt');
        }),
      );
      expect(injectedConcurrentAdopt).toBe(true);
      expect(existsSync(join(storageDir, adoptedKey))).toBe(true);
      expect(readFileSync(join(storageDir, adoptedKey), 'utf8')).toBe(adoptedBytes);
      expect(await fileRow(adoptedKey)).toMatchObject({ page_slug: slugAdopted, content_hash: sha256(adoptedBytes) });

      // Case 2: Creator A creates a new exclusive object and DB insert fails with NO concurrent adopter —
      // rollback still removes the unrecorded orphan object.
      const slugClean = `people/jack-example-${tag}`;
      await makePage(slugClean);
      const cleanKey = `${slugClean}/solo.pdf`;
      const cleanFile = writeTempInput(join(cwdFixtureDir, `rb-clean-${tag}`), 'solo.pdf', 'jack solo bytes');
      await withExecuteRawHook(
        engine,
        async (next, sql, params, opts) => {
          if (sql.includes('INSERT INTO files') && params?.includes(cleanKey)) {
            throw new Error('simulated solo creator DB failure');
          }
          return next(sql, params, opts);
        },
        async () => {
          await expect(
            operationsByName.file_upload!.handler(ctxFor(false), { path: cleanFile, page_slug: slugClean }),
          ).rejects.toThrow('simulated solo creator DB failure');
        },
      );
      expect(existsSync(join(storageDir, cleanKey))).toBe(false);
      expect(await fileRow(cleanKey)).toBeNull();

      // Case 3: DB is also unreachable during rollback probe — fail closed and keep stored bytes intact.
      const slugDbDown = `people/kate-example-${tag}`;
      await makePage(slugDbDown);
      const dbDownKey = `${slugDbDown}/memo.pdf`;
      const dbDownBytes = 'kate memo bytes';
      const dbDownFile = writeTempInput(join(cwdFixtureDir, `rb-down-${tag}`), 'memo.pdf', dbDownBytes);
      await withExecuteRawHook(
        engine,
        async (next, sql, params, opts) => {
          if (
            (sql.includes('INSERT INTO files') || sql.includes('SELECT 1 FROM files WHERE storage_path'))
            && params?.includes(dbDownKey)
          ) {
            throw new Error('simulated db outage during insert and rollback probe');
          }
          return next(sql, params, opts);
        },
        async () => {
          await expect(
            operationsByName.file_upload!.handler(ctxFor(false), { path: dbDownFile, page_slug: slugDbDown }),
          ).rejects.toThrow('simulated db outage during insert and rollback probe');
        },
      );
      expect(existsSync(join(storageDir, dbDownKey))).toBe(true);
      expect(readFileSync(join(storageDir, dbDownKey), 'utf8')).toBe(dbDownBytes);
    }), 60_000);

    test('Gap 4 syncFiles DB-error safety: failed sync insert keeps newly uploaded object for solo retry and concurrent identical-bytes adopter', () => withEnv(env(), async () => {
      const tag = randomUUID().slice(0, 8);

      // Case 1: Solo files sync creates a new object and its DB insert fails — storage object must be kept
      // (matching master) and a subsequent sync cleanly adopts the identical bytes.
      const soloSlug = `people/liam-example-${tag}`;
      await makePage(soloSlug);
      const soloKey = `${soloSlug}/notes.pdf`;
      const soloBytes = 'liam-example sync bytes';
      const soloSyncDir = join(workDir, `sync-db-err-solo-${tag}`);
      writeTempInput(soloSyncDir, soloKey, soloBytes);

      await withExecuteRawHook(
        engine,
        async (next, sql, params, opts) => {
          if (sql.includes('INSERT INTO files') && params?.includes(soloKey)) {
            throw new Error('simulated sync DB insert failure');
          }
          return next(sql, params, opts);
        },
        async () => {
          await expect(runFilesCaptured(engine, ['sync', soloSyncDir])).rejects.toThrow(
            'simulated sync DB insert failure',
          );
        },
      );
      expect(existsSync(join(storageDir, soloKey))).toBe(true);
      expect(readFileSync(join(storageDir, soloKey), 'utf8')).toBe(soloBytes);
      expect(await fileRow(soloKey)).toBeNull();

      _resetCliExitVerdictForTests();
      process.exitCode = 0;
      const retryRes = await runFilesCaptured(engine, ['sync', soloSyncDir]);
      expect(retryRes.exitCode).toBe(0);
      expect(retryRes.stdout).toContain('1 uploaded');
      expect(readFileSync(join(storageDir, soloKey), 'utf8')).toBe(soloBytes);
      expect(await fileRow(soloKey)).toMatchObject({ page_slug: soloSlug, content_hash: sha256(soloBytes) });

      // Case 2: Concurrent Sync B adopts identical bytes while Sync A's DB insert fails —
      // Sync A must never delete the object even if Sync B commits after Sync A's failure.
      const raceSlug = `people/maya-example-${tag}`;
      await makePage(raceSlug);
      const raceKey = `${raceSlug}/spec.pdf`;
      const raceBytes = 'maya-example concurrent sync bytes';
      const raceDirA = join(workDir, `sync-db-err-race-a-${tag}`);
      const raceDirB = join(workDir, `sync-db-err-race-b-${tag}`);
      writeTempInput(raceDirA, raceKey, raceBytes);
      writeTempInput(raceDirB, raceKey, raceBytes);

      let injectedConcurrentSync = false;
      let rollbackProbeCalled = false;
      await withExecuteRawHook(
        engine,
        async (next, sql, params, opts) => {
          if (sql.includes('SELECT 1 FROM files WHERE storage_path') && params?.includes(raceKey)) {
            rollbackProbeCalled = true;
          }
          if (injectedConcurrentSync && sql.includes('INSERT INTO files') && params?.includes(raceKey)) {
            throw new Error('simulated sync A DB failure alongside concurrent sync B');
          }
          return next(sql, params, opts);
        },
        () => withConcurrentUpload(engine, () => existsSync(join(storageDir, raceKey)), async () => {
          _resetCliExitVerdictForTests();
          process.exitCode = 0;
          const syncBRes = await runFilesCaptured(engine, ['sync', raceDirB]);
          expect(syncBRes.exitCode).toBe(0);
          expect(syncBRes.stdout).toContain('1 uploaded');
          injectedConcurrentSync = true;
        }, async () => {
          await expect(runFilesCaptured(engine, ['sync', raceDirA])).rejects.toThrow(
            'simulated sync A DB failure alongside concurrent sync B',
          );
        }),
      );
      expect(injectedConcurrentSync).toBe(true);
      expect(rollbackProbeCalled).toBe(false);
      expect(existsSync(join(storageDir, raceKey))).toBe(true);
      expect(readFileSync(join(storageDir, raceKey), 'utf8')).toBe(raceBytes);
      expect(await fileRow(raceKey)).toMatchObject({ page_slug: raceSlug, content_hash: sha256(raceBytes) });
    }), 60_000);
  });
}
