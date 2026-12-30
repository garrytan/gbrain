/**
 * #13447: a purge deletes the stored files that were attached to the page, and keeps every other one, because it may be the
 * only copy of a file from the notes folder. Cases and traps by @DaCal90. PGLite and Postgres, with and without managed
 * writes, on a local store and on an S3 stand-in.
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runFiles } from '../src/commands/files.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { purgeCompletion } from '../src/core/facts/purge-verify.ts';
import { operationsByName } from '../src/core/operations.ts';
import { dropKeptPages } from '../src/core/persistence/kept-pages.ts';
import { finishPagePurge } from '../src/core/persistence/page-purge.ts';
import { sortDroppedFiles } from '../src/core/persistence/stored-files.ts';
import { createStorage } from '../src/core/storage.ts';
import { keptBrain, note, type KeptBrain } from './helpers/kept-brain.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { testBackends } from './helpers/test-backends.ts';

const PLAN = 'notes/plan', FILE = `${PLAN}/scan.mp4`, BYTES = 'the only copy';

/** An S3 bucket in memory: what the backend's PUT, HEAD, GET and DELETE need. */
const objects = new Map<string, { body: Buffer; meta: Record<string, string> }>();
const bucket = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
  const key = decodeURIComponent(new URL(req.url).pathname).replace(/^\/bucket\//, ''), found = objects.get(key);
  if (req.method === 'DELETE') { objects.delete(key); return new Response(null, { status: 204 }); }
  if (req.method === 'PUT') {
    if (found && req.headers.get('if-none-match') === '*') return new Response('<Error><Code>PreconditionFailed</Code></Error>', { status: 412, headers: { 'content-type': 'application/xml' } });
    objects.set(key, { body: Buffer.from(await req.arrayBuffer()), meta: Object.fromEntries([...req.headers].filter(([name]) => name.startsWith('x-amz-meta-'))) });
    return new Response(null, { headers: { etag: '"etag"' } });
  }
  const headers = { ...found?.meta, etag: '"etag"', 'content-length': String(found?.body.length ?? 0) };
  if (req.method === 'HEAD') return new Response(null, { status: found ? 200 : 404, headers });
  return found ? new Response(new Uint8Array(found.body), { headers }) : new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
} });
afterAll(() => bucket.stop(true));

interface Desk {
  at: KeptBrain; folder: string;
  /** Writes a file into a folder outside the brain and returns its path. */
  file(name: string, body?: string): string;
  /** `gbrain files ...` as before the change to managed writes; returns what it printed and its exit code. */
  files(...args: string[]): Promise<{ out: string; exit: number }>;
  stored(path: string): Promise<boolean>;
  purge(slug?: string): Promise<Record<string, any>>;
  status(): Promise<Record<string, any>>;
  /** Deletes the page and lets the nightly cleanup erase it, which leaves a kept copy. */
  erase(slug?: string): Promise<void>;
}

async function desk(at: KeptBrain, kind: 'local' | 's3', run: (desk: Desk) => Promise<void>) {
  const home = process.env.GBRAIN_HOME!, folder = join(home, 'folder');
  objects.clear();
  const storage = kind === 'local' ? { backend: 'local' as const, bucket: 'files', localPath: join(home, 'store') }
    : { backend: 's3' as const, bucket: 'bucket', endpoint: `http://127.0.0.1:${bucket.port}`, region: 'us-east-1', accessKeyId: 'test-key', secretAccessKey: 'test-secret' };
  mkdirSync(join(home, '.gbrain'), { recursive: true }); mkdirSync(folder, { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', embedding_disabled: true, storage }));
  Object.assign(at.ctx.config, { storage });
  let last = '';
  await run({ at, folder,
    file: (name, body = BYTES) => { const path = join(folder, name); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); return path; },
    files: async (...args) => {
      const lines: string[] = [], take = (...parts: unknown[]) => { lines.push(parts.join(' ')); };
      const spies = [spyOn(console, 'log').mockImplementation(take), spyOn(console, 'error').mockImplementation(take)];
      _resetCliExitVerdictForTests();
      try { await at.raw(() => runFiles(at.engine, args)); return { out: lines.join('\n'), exit: currentExitCode() }; }
      finally { spies.forEach(spy => spy.mockRestore()); _resetCliExitVerdictForTests(); process.exitCode = 0; }
    },
    stored: async path => (await createStorage(storage)).exists(path),
    purge: async (slug = PLAN) => { last = randomUUID(); return at.call('delete_page', { slug, purge: true, request_id: last }); },
    status: async () => purgeCompletion(at.engine, (await at.engine.readDeletePageRequest('default', last))!),
    erase: async (slug = PLAN) => { await at.remove(slug); await at.night(); },
  });
}

const COMMAND = `gbrain files remove ${FILE}`;
/** The answer names the file as kept, says how to delete it, and does not say that it was deleted or that it should be. */
function expectKept(answer: Record<string, any>, path = FILE) {
  expect([answer.purge.blobs_kept, answer.purge.blobs_deleted, answer.purge.blobs_remaining]).toEqual([[path], 0, []]);
  expect(answer.message).toContain(`GBrain kept a file in the file storage: ${path}.`);
  expect(answer.next.join('\n')).toContain(`gbrain files remove ${path}`);
  expect(answer.next.join('\n')).not.toContain('delete those files there');
  expect(answer.incomplete_reason ?? 'stored_file_kept').toBe('stored_file_kept');
}

for (const backend of testBackends()) for (const managed of [true, false]) {
  const kinds = managed || backend === 'pglite' ? ['local', 's3'] as const : ['local'] as const;
  for (const kind of kinds) describe(`${backend}, ${managed ? 'managed' : 'unmanaged'}, ${kind}`, () => {
    const it = (name: string, run: (desk: Desk) => Promise<void>) => test(name, () => keptBrain(backend, managed, at => desk(at, kind, run)), 120_000);

    it('a file moved out with upload-raw stays after the purge and is named', async d => {
      await d.at.put(PLAN, note('The plan.'));
      const original = d.file('scan.mp4');
      await d.files('upload-raw', original, '--page', PLAN);
      rmSync(original);
      const answer = await d.purge();
      expect(await d.stored(FILE)).toBe(true);
      expectKept(answer);
      expect(existsSync(`${original}.redirect.yaml`)).toBe(true);
      const status = await d.status();
      expect(status.message).toContain(FILE);
      expect(status.next.join('\n')).toContain(COMMAND);
      expect(status.kept_files).toEqual([FILE]);
    });

    it('a file stored with files sync stays after the purge and is named', async d => {
      await d.at.put(PLAN, note('The plan.'));
      const original = d.file(FILE);
      await d.files('sync', d.folder);
      rmSync(original);
      const answer = await d.purge();
      expect(await d.stored(FILE)).toBe(true);
      expectKept(answer);
    });

    it('erasing the kept copy of a page keeps such a file and names it, and deletes an attached one', async d => {
      await d.at.put(PLAN, note('The plan.'));
      const original = d.file(FILE);
      await d.files('sync', d.folder);
      rmSync(original);
      await d.files('upload', d.file('memo.txt', 'attached'), '--page', PLAN);
      await d.erase();
      if (!managed) await d.at.engine.executeRaw('DELETE FROM files');
      const [copy] = await d.at.copies(PLAN);
      const answer = await d.at.cli('kept', 'erase', String(copy!.id), '--yes');
      expect([await d.stored(FILE), await d.stored(`${PLAN}/memo.txt`)]).toEqual([true, false]);
      expect(answer).toMatchObject({ erased: 1, files_kept: [FILE] });
      expect(answer.files_left).toBeUndefined();
      expect(answer.next.join('\n')).toContain(COMMAND);
    });

    it('purging a new page with the old name keeps the file of the old one and names it', async d => {
      await d.at.put(PLAN, note('The plan.'));
      const original = d.file(FILE);
      await d.files('sync', d.folder);
      rmSync(original);
      await d.erase();
      await d.at.put(PLAN, note('Another plan.'));
      expectKept(await d.purge());
      expect(await d.stored(FILE)).toBe(true);
    });

    it('an agent over MCP cannot purge, and neither the page nor its stored file changes', async d => {
      await d.at.put(PLAN, note('The plan.'));
      await d.files('upload', d.file(FILE), '--page', PLAN);
      const refused = await dispatchToolCall(d.at.engine, 'delete_page', { slug: PLAN, purge: true, request_id: randomUUID() }, { remote: true, sourceId: 'default' });
      expect(refused.isError).toBe(true);
      expect(refused.content.map(part => part.text).join(' ')).toContain('permission_denied');
      expect(await d.stored(FILE)).toBe(true);
      expect(await d.at.engine.executeRaw('SELECT storage_path FROM files WHERE storage_path = $1', [FILE])).toHaveLength(1);
    });

    it('a file attached with files upload or file_upload goes with its page, also a private one', async d => {
      await d.at.put(PLAN, note('The plan.', 'visibility: private'));
      await d.files('upload', d.file('memo.txt', 'attached'), '--page', PLAN);
      await d.at.raw(() => operationsByName.file_upload!.handler(d.at.ctx, { path: d.file('photo.png', 'a photo'), page_slug: PLAN }));
      const paths = [`${PLAN}/memo.txt`, `${PLAN}/photo.png`];
      expect(await Promise.all(paths.map(d.stored))).toEqual([true, true]);
      const answer = await d.purge();
      expect(await Promise.all(paths.map(d.stored))).toEqual([false, false]);
      expect(answer.purge).toMatchObject({ blobs_deleted: 2, blobs_remaining: [], blobs_kept: [], folder_files: [] });
      expect(`${answer.message} ${answer.next}`).not.toContain('files remove');
    });
  });
}

for (const backend of testBackends()) describe(`${backend}: what decided the earlier attempts`, () => {
  const it = (name: string, run: (desk: Desk) => Promise<void>, managed = true) => test(name, () => keptBrain(backend, managed, at => desk(at, 'local', run)), 120_000);
  const page = (d: Desk) => d.at.put(PLAN, note('The plan.'));

  it('an attachment that replaces a file at the same path goes', async d => {
    await page(d);
    await d.files('upload-raw', d.file('scan.mp4'), '--page', PLAN);
    await d.files('upload', d.file('scan.mp4', 'an attachment now'), '--page', PLAN);
    expect((await d.purge()).purge).toMatchObject({ blobs_deleted: 1, blobs_kept: [] });
    expect(await d.stored(FILE)).toBe(false);
  });

  it('the same bytes uploaded over a file of the folder do not make it an attachment, also when its object was gone', async d => {
    await page(d);
    await d.files('sync', dirname(dirname(dirname(d.file(FILE)))));
    await d.files('upload', join(d.folder, FILE), '--page', PLAN);
    rmSync(join(process.env.GBRAIN_HOME!, 'store', FILE));
    await d.files('upload', join(d.folder, FILE), '--page', PLAN);
    expectKept(await d.purge());
  });

  it('a file attached first belongs to the folder once files sync finds it there', async d => {
    await page(d);
    await d.files('upload', d.file(FILE), '--page', PLAN);
    expect((await d.files('sync', d.folder)).out).toContain('1 skipped');
    expectKept(await d.purge());
    expect(await d.stored(FILE)).toBe(true);
  });

  it('a file attached first belongs to the folder once files redirect replaces the original with a pointer', async d => {
    await page(d);
    await d.files('upload', d.file(FILE), '--page', PLAN);
    d.file('.supabase', 'prefix: old/\nbucket: files\n');
    const { out } = await d.files('redirect', d.folder);
    expect([out.includes('1'), existsSync(join(d.folder, FILE)), existsSync(join(d.folder, `${FILE}.redirect.yaml`))]).toEqual([true, false, true]);
    expectKept(await d.purge());
    expect(await d.stored(FILE)).toBe(true);
  });

  it('a file attached first belongs to the folder once files mirror finds it there', async d => {
    const original = d.file('scan.mp4'), path = /Would upload: (\S+)/.exec((await d.files('mirror', d.folder, '--dry-run')).out)![1]!, slug = dirname(path);
    await d.at.put(slug, note('The plan.'));
    await d.files('upload', original, '--page', slug);
    expect((await d.files('mirror', d.folder)).out).toContain('Mirrored 0 files');
    rmSync(original);
    expectKept(await d.purge(slug), path);
    expect(await d.stored(path)).toBe(true);
  });

  it('an upload that finds its bytes already in the storage does not claim them', async d => {
    await page(d);
    await (await createStorage(d.at.ctx.config.storage as never)).upload(FILE, Buffer.from(BYTES));
    await d.files('upload', d.file(FILE), '--page', PLAN);
    expectKept(await d.purge());
  });

  for (const order of ['older first', 'newer first']) it(`two kept copies of one path, one attached and one from the folder: the file stays, ${order}`, async d => {
    await page(d);
    await d.files('upload', d.file(FILE), '--page', PLAN);
    await d.erase();
    await page(d);
    await d.files('sync', d.folder);
    await d.erase();
    const copies = (await d.at.copies(PLAN)).sort((a, b) => order === 'older first' ? a.id - b.id : b.id - a.id);
    expect(copies).toHaveLength(2);
    expect((await d.at.cli('kept', 'erase', String(copies[0]!.id), '--yes')).files_kept).toBeUndefined();
    expect(await d.at.cli('kept', 'erase', String(copies[1]!.id), '--yes')).toMatchObject({ files_kept: [FILE] });
    expect(await d.stored(FILE)).toBe(true);
  });

  it('erasing the copy that did not know keeps the file when the other copy says attached', async d => {
    await page(d);
    await d.files('sync', dirname(dirname(dirname(d.file(FILE)))));
    await d.erase();
    if (!(await d.at.copies(PLAN)).length) throw new Error('no copy');
    await page(d);
    await d.files('upload', d.file(FILE), '--page', PLAN);
    await d.at.raw(() => d.at.engine.executeRaw(`UPDATE files SET metadata = jsonb_build_object('storage', 'local', 'attached_sha256', content_hash) WHERE storage_path = $1`, [FILE]));
    await d.erase();
    const copies = (await d.at.copies(PLAN)).sort((a, b) => a.id - b.id);
    expect(copies).toHaveLength(2);
    expect(await d.at.cli('kept', 'erase', ...copies.map(copy => String(copy.id)), '--yes')).toMatchObject({ erased: 2, files_kept: [FILE] });
    expect(await d.stored(FILE)).toBe(true);
  });

  it('files mirror claims a file for the folder also when it has to store it again', async d => {
    const original = d.file('scan.mp4'), path = /Would upload: (\S+)/.exec((await d.files('mirror', d.folder, '--dry-run')).out)![1]!, slug = dirname(path);
    await d.at.put(slug, note('The plan.'));
    await d.files('upload', original, '--page', slug);
    rmSync(join(process.env.GBRAIN_HOME!, 'store', path));
    expect((await d.files('mirror', d.folder)).out).toContain('Mirrored 1 files');
    rmSync(original);
    expectKept(await d.purge(slug), path);
    expect(await d.stored(path)).toBe(true);
  });

  it('files remove takes a path only as GBrain stores it, and no other spelling of a file a page has', async d => {
    await page(d);
    await d.files('upload', d.file(FILE), '--page', PLAN);
    for (const path of [`./${FILE}`, `/${FILE}`, `notes//plan/scan.mp4`, `notes/x/../plan/scan.mp4`, 'notes\\..\\notes/plan/scan.mp4']) await expect(d.files('remove', path, '--yes')).rejects.toThrow('is not a storage path');
    const accent = 'notes/plan/\u00c9cole.mp4';
    await d.files('upload', d.file(accent), '--page', PLAN);
    for (const path of [FILE.toUpperCase(), FILE.replaceAll('/', '\\'), accent, accent.normalize('NFD')]) await expect(d.files('remove', path, '--yes')).rejects.toThrow('still listed for the page notes/plan');
    await d.erase();
    await d.at.raw(() => d.at.engine.executeRaw('DELETE FROM files'));
    for (const path of [FILE.toUpperCase(), FILE.replaceAll('/', '\\'), accent, accent.normalize('NFD')]) await expect(d.files('remove', path, '--yes')).rejects.toThrow('kept copy of a deleted page');
    expect(await d.stored(FILE)).toBe(true);
  });

  // One connection, so SET ROLE holds for the whole command.
  if (backend === 'pglite') for (const [login, option, rights] of [['no rights', 'BYPASSRLS', 'REVOKE ALL ON kept_page_rows FROM'], ['row security', 'NOBYPASSRLS', 'GRANT ALL ON kept_page_rows TO']] as const) {
    it(`a login that can't change the kept copies (${login}) replaces and removes no file that one of them may need`, async d => {
      const original = d.file('scan.mp4');
      await d.files('mirror', d.folder);
      // An attached copy, and a later one of the same file from the notes folder.
      await page(d);
      await d.files('upload', d.file(FILE), '--page', PLAN);
      await d.erase();
      await page(d);
      await d.files('sync', dirname(dirname(dirname(d.file(FILE)))));
      await d.at.raw(() => d.at.engine.executeRaw(`UPDATE kept_page_rows SET data = jsonb_set(data, '{metadata,attached_sha256}', to_jsonb(data->>'content_hash')) WHERE tbl = 'files'`));
      await d.erase();
      const newest = Math.max(...(await d.at.copies(PLAN)).map(copy => copy.id));
      const raw = d.at.engine.executeRaw.bind(d.at.engine);
      for (const sql of [`CREATE ROLE other_login ${option}`, 'GRANT USAGE ON SCHEMA public TO other_login', 'GRANT ALL ON ALL TABLES IN SCHEMA public TO other_login', `${rights} other_login`, 'SET ROLE other_login']) await raw(sql);
      try {
        for (const args of [['redirect', d.folder], ['mirror', d.folder], ['remove', FILE, '--yes']]) await expect(runFiles(d.at.engine, args)).rejects.toThrow('kept copies of deleted pages');
        if (login === 'no rights') {
          await raw('RESET ROLE'); await raw('GRANT SELECT, DELETE ON kept_page_rows TO other_login'); await raw('SET ROLE other_login');
          await expect(d.at.engine.transaction(tx => dropKeptPages(tx, 'default', { ids: [newest] }))).rejects.toThrow('kept copies of deleted pages');
        }
      } finally { await raw('RESET ROLE'); }
      expect(existsSync(original)).toBe(true);
      expect(await d.at.copies(PLAN)).toHaveLength(2);
    });
  }

  it('an attachment that could not be deleted and a kept file each get their own sentence', async d => {
    await page(d);
    await d.files('upload-raw', d.file('scan.mp4'), '--page', PLAN);
    await d.files('upload', d.file('memo.txt', 'attached'), '--page', PLAN);
    const store = join(process.env.GBRAIN_HOME!, 'store', PLAN, 'memo.txt');
    rmSync(store); mkdirSync(store); // a folder can't be unlinked
    const answer = await d.purge();
    expect(answer.purge).toMatchObject({ blobs_remaining: [`${PLAN}/memo.txt`], blobs_kept: [FILE], blobs_deleted: 0 });
    expect(answer.message).toContain(`could not confirm that its attached files are deleted from the file storage: ${PLAN}/memo.txt.`);
    expect(answer.message).toContain(`GBrain kept a file in the file storage: ${FILE}.`);
    expect(answer.next.join('\n')).toContain(COMMAND);
    expect(answer.next.join('\n')).toContain(`gbrain files remove ${PLAN}/memo.txt`);
  });

  it('a file whose stored object is gone already is not named', async d => {
    await page(d);
    await d.files('upload-raw', d.file('scan.mp4'), '--page', PLAN);
    rmSync(join(process.env.GBRAIN_HOME!, 'store', FILE));
    const answer = await d.purge(), status = await d.status();
    expect(answer.purge).toMatchObject({ blobs_kept: [], blobs_remaining: [] });
    for (const said of [answer, status]) expect(`${said.message} ${said.next}`).not.toContain('scan.mp4');
  });

  it('without an answer from the storage the file is named as not checked', async d => {
    await page(d);
    await d.files('upload-raw', d.file('scan.mp4'), '--page', PLAN);
    Object.assign(d.at.ctx.config, { storage: undefined });
    const answer = await d.purge();
    expectKept(answer);
    expect(answer.message).toContain('could not check what is still there');
  });

  it('a newer original at the path of a kept file is a conflict that names the command, and goes through after it', async d => {
    await page(d);
    await d.files('sync', dirname(dirname(dirname(d.file(FILE)))));
    await d.purge();
    await d.at.put('notes/other', note('Another page.'));
    d.file(FILE, 'a newer original');
    const refused = await d.files('sync', d.folder);
    expect(refused).toMatchObject({ exit: 1 });
    expect(refused.out).toContain(COMMAND);
    const asked = await d.files('remove', FILE);
    expect([asked.exit, await d.stored(FILE)]).toEqual([3, true]);
    expect((await d.files('remove', FILE, '--yes', '--dry-run')).out).toContain('would delete');
    expect(await d.stored(FILE)).toBe(true);
    expect(await d.files('remove', FILE, '--yes')).toEqual({ exit: 0, out: `Deleted from the file storage: ${FILE}` });
    expect(await d.stored(FILE)).toBe(false);
    expect((await d.files('remove', FILE, '--yes', '--json')).out).toContain('not_in_storage');
    expect((await d.files('sync', d.folder)).out).toContain('1 uploaded');
  });

  it('files remove refuses a file that a page or a kept copy still has', async d => {
    await page(d);
    await d.files('upload', d.file(FILE), '--page', PLAN);
    await expect(d.files('remove', FILE, '--yes')).rejects.toThrow('still listed for the page notes/plan');
    await d.erase();
    await expect(d.files('remove', FILE, '--yes')).rejects.toThrow('kept copy of a deleted page');
    expect(await d.stored(FILE)).toBe(true);
  });

  it('a page with 3,000 files is purged, and its stored request holds no hash of them', async d => {
    await page(d);
    const id = await d.at.id(PLAN);
    await d.at.raw(() => d.at.engine.executeRaw(`INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash, metadata)
      SELECT 'default', $1, $2::int, n || '.pdf', $1 || '/file-' || n || '.pdf', md5(n::text) || md5(n::text), jsonb_build_object('storage', 'local', 'attached_sha256', CASE WHEN n % 2 = 0 THEN md5(n::text) || md5(n::text) END) FROM generate_series(1, 3000) AS n`, [PLAN, id]));
    const answer = await d.purge();
    expect([answer.status, answer.purge.blobs_deleted, answer.purge.removed.files]).toEqual(['purged', 1500, 3000]);
    const [row] = await d.at.engine.executeRaw<{ text: string }>("SELECT r::text AS text FROM persistence_requests r WHERE operation = 'delete_page' ORDER BY sequence DESC LIMIT 1");
    expect(row!.text).toContain('file-7.pdf');
    for (const n of ['7', '8']) expect(row!.text).not.toContain(new Bun.CryptoHasher('md5').update(n).digest('hex').slice(0, 12));
  });

  it('a file the page has in the notes folder is named there and never as stored', async d => {
    await page(d);
    const id = await d.at.id(PLAN), put = (name: string, metadata: string) => d.at.raw(() => d.at.engine.executeRaw(`INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash, metadata)
      VALUES ('default', $1, $2, $3, 'notes/.raw/plan/' || $3, 'abc', $4::text::jsonb)`, [PLAN, id, name, metadata]));
    await put('a.pdf', '{"storage":"git"}'); await put('b.pdf', JSON.stringify('{"storage":"git"}')); await put('gone.pdf', '{"storage":"git"}');
    for (const name of ['a.pdf', 'b.pdf']) { mkdirSync(join(d.at.root, 'notes/.raw/plan'), { recursive: true }); writeFileSync(join(d.at.root, 'notes/.raw/plan', name), 'x'); }
    const answer = await d.purge();
    expect(answer.purge).toMatchObject({ blobs_kept: [], blobs_remaining: [], blobs_deleted: 0 });
    expect([...answer.purge.folder_files].sort()).toEqual(['notes/.raw/plan/a.pdf', 'notes/.raw/plan/b.pdf']);
    expect(answer.message).toContain('The notes folder has 2 files stored for the page');
    expect(readFileSync(join(d.at.root, 'notes/.raw/plan/a.pdf'), 'utf8')).toBe('x');
  });

  it('a purge that an older version committed deletes no stored file when this one finishes it', async d => {
    const store = await createStorage(d.at.ctx.config.storage as never);
    await store.upload(FILE, Buffer.from(BYTES));
    const answer = await finishPagePurge(d.at.ctx, { status: 'purged', source_id: 'default', slug: PLAN, request_id: randomUUID(), purge: { blobs: [FILE], removed: {} } }) as Record<string, any>;
    expect(answer.purge).toMatchObject({ blobs_deleted: 0, blobs_kept: [FILE], blobs_remaining: [] });
    expect(await d.stored(FILE)).toBe(true);
  });
});

test('one rule: a path is deleted only if every row that names it was attached with the bytes it has now', () => {
  const row = (path: string, metadata: unknown, content_hash: string | null = 'sha256:aa') => ({ path, metadata, content_hash });
  expect(sortDroppedFiles([row('attached', { storage: 's3', attached_sha256: 'aa' }), row('both', { attached_sha256: 'aa' }), row('both', {}), row('stale', { attached_sha256: 'bb' }), row('old', { storage: 's3' }), row('none', null, null),
    row('broken', '{'), row('git', { storage: 'git', attached_sha256: 'aa' }), row('git-text', '{"storage":"git"}'), row('text', '{"attached_sha256":"aa"}'), row('mixed', { attached_sha256: 'aa' }), row('mixed', { storage: 'git' }), row('', { attached_sha256: 'aa' })])).toEqual({
    blobs: ['attached'], blobs_kept: ['both', 'stale', 'old', 'none', 'broken', 'text', 'mixed'], folder_files: ['git', 'git-text', 'mixed'] });
});
