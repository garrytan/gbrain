/**
 * An ordered purge of expired pages (#13109) and the removal of a source (#12790) delete the stored files that were attached
 * to those pages and name every other one; a file that is not certainly the attached one, or that an upload needs at that
 * moment, stays (#13224). Cases by @DaCal90. PGLite and Postgres, with and without managed writes.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { runSources } from '../src/commands/sources.ts';
import { purgeStaleCheckpoints } from '../src/core/op-checkpoint.ts';
import { purgeExpiredSources } from '../src/core/destructive-guard.ts';
import { operationsByName } from '../src/core/operations.ts';
import { runPersistenceAdministration } from '../src/core/persistence/administration.ts';
import { parseSourceLifecycleArgs } from '../src/commands/sources-lifecycle-args.ts';
import { onlyTheirs, recordDroppedFiles, settleOwedFiles, takeBackUpload, type DroppedFile } from '../src/core/persistence/stored-files.ts';
import { removeSource } from '../src/core/sources-ops.ts';
import { createStorage } from '../src/core/storage.ts';
import { LocalStorage } from '../src/core/storage/local.ts';
import { keptBrain, note } from './helpers/kept-brain.ts';
import { desk, PLAN, type Desk } from './helpers/stored-files-desk.ts';
import { testBackends } from './helpers/test-backends.ts';

const MEMO = `${PLAN}/memo.txt`, SCAN = `${PLAN}/scan.mp4`;

/** A page with an attached file and one that `files sync` found in the notes folder. */
async function filled(d: Desk) {
  await d.at.put(PLAN, note('The plan.'));
  const original = d.file(SCAN);
  await d.files('sync', d.folder);
  rmSync(original);
  await d.files('upload', d.file('memo.txt', 'attached'), '--page', PLAN);
  expect(await there(d)).toEqual([true, true]);
}
const there = async (d: Desk) => [await d.stored(MEMO), await d.stored(SCAN)];
const purge = (d: Desk) => said(() => d.at.cli('purge-deleted', '--yes', '--allow-bulk-purge'));
/** Runs it and returns what it said on stderr. */
async function said(run: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [], take = (...parts: unknown[]) => { lines.push(parts.join(' ')); };
  const spies = [spyOn(console, 'error').mockImplementation(take), spyOn(console, 'log').mockImplementation(take)];
  try { await run(); return lines.join('\n'); } finally { spies.forEach(spy => spy.mockRestore()); }
}
const owed = async (d: Desk) => (await d.at.engine.executeRaw("SELECT 1 FROM op_checkpoints WHERE op = 'stored-file-delete'")).length;
/** A second source with an attached file, one from the notes folder and one only a kept copy names. */
async function sourced(d: Desk) {
  await d.at.raw(async () => {
    await d.at.engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('work', 'work', '{}'::jsonb)");
    await d.at.engine.putPage(PLAN, { type: 'note', title: 'Plan', compiled_truth: 'The plan.' }, { sourceId: 'work' });
  });
  const original = d.file(SCAN);
  await d.files('sync', d.folder);
  rmSync(original);
  await d.at.raw(() => d.at.engine.executeRaw("UPDATE files SET source_id = 'work', page_id = (SELECT id FROM pages WHERE source_id = 'work' AND slug = $1), page_slug = $1", [PLAN]));
  await d.files('upload', d.file('memo.txt', 'attached'), '--page', PLAN, '--source', 'work');
  expect(await there(d)).toEqual([true, true]);
}

for (const backend of testBackends()) for (const managed of [true, false]) describe(`${backend}, ${managed ? 'managed' : 'unmanaged'}`, () => {
  const on = (kind: 'local' | 's3') => (name: string, run: (desk: Desk) => Promise<void>) => test(`${name} (${kind})`, () => keptBrain(backend, managed, at => desk(at, kind, run)), 120_000);
  const it = on('local');

  for (const kind of ['local', 's3'] as const) on(kind)('an ordered purge deletes the attached file of an expired page and names the other', async d => {
    await filled(d);
    await d.at.remove(PLAN);
    const text = await purge(d);
    expect(await there(d)).toEqual([false, true]);
    expect(text).toContain(`GBrain kept a file in the file storage: ${SCAN}.`);
    expect(text).toContain(`gbrain files remove ${SCAN}`);
    expect(await d.at.engine.executeRaw('SELECT storage_path FROM files')).toEqual([]);
    expect(await owed(d)).toBe(0);
  });

  it('the nightly cleanup keeps every file for the kept copy, lists none, and an ordered purge after it deletes the attached one', async d => {
    await filled(d);
    await d.at.remove(PLAN);
    await d.at.night();
    expect(await there(d)).toEqual([true, true]);
    expect((await d.files('list')).out).not.toContain('memo.txt');
    const [copy] = await d.at.copies(PLAN);
    await d.at.cli('kept', 'erase', String(copy!.id), '--yes');
    expect(await there(d)).toEqual([false, true]);
  });

  it('a page brought back from its kept copy has its files again', async d => {
    await filled(d);
    await d.at.remove(PLAN);
    await d.at.night();
    const [copy] = await d.at.copies(PLAN);
    await d.at.cli('kept', 'restore', String(copy!.id));
    expect((await d.at.engine.executeRaw<{ path: string }>('SELECT storage_path AS path FROM files WHERE page_id IS NOT NULL ORDER BY 1')).map(row => row.path)).toEqual([MEMO, SCAN]);
    expect(await there(d)).toEqual([true, true]);
  });

  it('a storage that does not answer costs nothing: the next cleanup deletes the file, also weeks later', async d => {
    await filled(d);
    await d.at.remove(PLAN);
    const down = spyOn(LocalStorage.prototype, 'delete').mockImplementation(async () => { throw new Error('storage down'); });
    try { expect(await purge(d)).toContain(`Not deleted from storage: ${MEMO}`); } finally { down.mockRestore(); }
    expect(await there(d)).toEqual([true, true]);
    await d.at.raw(() => d.at.engine.executeRaw("UPDATE op_checkpoints SET updated_at = now() - interval '30 days' WHERE op = 'stored-file-delete'"));
    await purgeStaleCheckpoints(d.at.engine);
    await d.at.night();
    expect(await there(d)).toEqual([false, true]);
    expect(await owed(d)).toBe(0);
  });

  it('delete_page --status stops naming a file that a later purge deleted', async d => {
    await filled(d);
    const down = spyOn(LocalStorage.prototype, 'delete').mockImplementation(async () => { throw new Error('storage down'); });
    try { expect((await d.purge()).purge.blobs_remaining).toEqual([MEMO]); } finally { down.mockRestore(); }
    expect((await d.status()).message).toContain(MEMO);
    await d.at.night();
    expect(await d.stored(MEMO)).toBe(false);
    expect((await d.status()).message).not.toContain(MEMO);
  });

  it('a file with other bytes, or from another storage, at the path of an attached one stays and is named', async d => {
    await filled(d);
    await d.files('upload', d.file('moved.txt', 'moved'), '--page', PLAN);
    const store = await createStorage(d.at.ctx.config.storage as never);
    await store.upload(MEMO, Buffer.from('of another brain'));
    await d.at.raw(() => d.at.engine.executeRaw(`UPDATE files SET metadata = metadata || '{"storage":"s3"}'::jsonb WHERE filename = 'moved.txt'`));
    await d.at.remove(PLAN);
    const text = await purge(d);
    expect([await d.stored(MEMO), await d.stored(`${PLAN}/moved.txt`)]).toEqual([true, true]);
    expect(text).toContain(MEMO);
    expect(text).toContain(`${PLAN}/moved.txt`);
  });

  it('removing a source deletes its attached files and names the others', async d => {
    await sourced(d);
    const text = await said(() => (managed ? (fn: () => Promise<unknown>) => fn() : d.at.raw)(() => removeSource(d.at.engine, { id: 'work', confirmDestructive: true, remote: false })));
    expect(await there(d)).toEqual([false, true]);
    expect(text).toContain(`GBrain kept a file in the file storage: ${SCAN}.`);
    expect(await owed(d)).toBe(0);
  });

  it('--keep-storage leaves the files of the source and names them', async d => {
    await sourced(d);
    const text = await said(() => managed
      ? runPersistenceAdministration(d.at.engine, 'source_lifecycle', parseSourceLifecycleArgs(['remove', 'work', '--confirm-destructive', '--keep-storage']).params)
      : d.at.raw(() => runSources(d.at.engine, ['remove', 'work', '--confirm-destructive', '--keep-storage'])));
    expect(await there(d)).toEqual([true, true]);
    expect(text).toContain('--keep-storage left 2 files of source work in the file storage');
    expect(text).toContain(MEMO);
    expect(await owed(d)).toBe(0);
  });

  for (const named of managed ? [true] : [true, false]) it(`--keep-storage leaves them too when an archived source is purged ${named ? 'by name' : 'because it expired'}`, async d => {
    await sourced(d);
    await d.at.raw(() => d.at.engine.executeRaw("UPDATE sources SET archived = true, archived_at = now() - interval '9 days', archive_expires_at = now() - interval '6 days' WHERE id = 'work'"));
    const args = ['purge', ...(named ? ['work'] : []), '--confirm-destructive', '--keep-storage'];
    const text = await said(() => managed ? runPersistenceAdministration(d.at.engine, 'source_lifecycle', parseSourceLifecycleArgs(args).params)
      : d.at.raw(() => runSources(d.at.engine, args)));
    expect(await d.at.engine.executeRaw("SELECT 1 FROM sources WHERE id = 'work'")).toEqual([]);
    expect(await there(d)).toEqual([true, true]);
    expect(text).toContain('--keep-storage left 2 files of source work in the file storage');
    expect(await owed(d)).toBe(0);
  });

  it('a login that cannot see the kept copies deletes no file and leaves it to one that can', async d => {
    await filled(d);
    const role = `files_role_${randomUUID().slice(0, 8)}`;
    await d.at.raw(async () => {
      await d.at.engine.executeRaw(`INSERT INTO kept_pages (source_id, slug, page_id, deleted_at) VALUES ('default', 'notes/old', 999999, now())`);
      await d.at.engine.executeRaw(`INSERT INTO kept_page_rows (kept_id, tbl, data) SELECT (SELECT max(id) FROM kept_pages), 'files', to_jsonb(f) FROM files f WHERE filename = 'memo.txt'`);
      await d.at.engine.executeRaw(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
      await d.at.engine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await d.at.engine.executeRaw(`GRANT ALL ON ALL TABLES IN SCHEMA public TO ${role}`);
      for (const { t } of await d.at.engine.executeRaw<{ t: string }>("SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' AND rowsecurity AND tablename NOT IN ('kept_pages', 'kept_page_rows')"))
        await d.at.engine.executeRaw(`CREATE POLICY ${role}_open ON ${t} FOR ALL TO ${role} USING (true) WITH CHECK (true)`);
    });
    try {
      const text = await said(() => d.at.raw(() => d.at.engine.transaction(async tx => {
        await tx.executeRaw(`SET LOCAL ROLE ${role}`);
        const rows = await tx.executeRaw<DroppedFile>("DELETE FROM files WHERE filename = 'memo.txt' RETURNING storage_path AS path, metadata, content_hash");
        await recordDroppedFiles(tx, 'default', await onlyTheirs(tx, rows));
        await settleOwedFiles(tx);
      })));
      expect(text).toContain(`Not deleted from storage: ${MEMO}`);
      expect([await d.stored(MEMO), await owed(d)]).toEqual([true, 1]);
      await d.at.night();
      expect([await d.stored(MEMO), await owed(d)]).toEqual([true, 0]);
    } finally {
      await d.at.raw(() => d.at.engine.executeRaw(`DROP OWNED BY ${role}`)); await d.at.raw(() => d.at.engine.executeRaw(`DROP ROLE ${role}`));
    }
  });

  it('an upload that could not be recorded takes back only its own bytes that nothing names', async d => {
    await filled(d);
    const store = await createStorage(d.at.ctx.config.storage as never), sha = (text: string) => createHash('sha256').update(text).digest('hex');
    const back = async (path: string, body: string) => { await takeBackUpload(d.at.engine, store, path, sha(body)); return store.exists(path); };
    await store.upload('Notes/plan/memo.txt', Buffer.from('attached'));
    expect(await back('Notes/plan/memo.txt', 'attached')).toBe(true);
    await store.upload('notes/new.txt', Buffer.from('new'));
    expect(await back('notes/new.txt', 'older')).toBe(true);
    expect(await back('notes/new.txt', 'new')).toBe(false);
    await d.at.remove(PLAN);
    await d.at.night();
    expect(await back(MEMO, 'attached')).toBe(true);
  });

  it('a file replaced while its bytes are being checked stays', async d => {
    await filled(d);
    await d.at.remove(PLAN);
    const real = LocalStorage.prototype.hashObject;
    const slow = spyOn(LocalStorage.prototype, 'hashObject').mockImplementation(async function (this: LocalStorage, path: string) {
      const found = await real.call(this, path);
      if (path === MEMO) await this.upload(MEMO, Buffer.from('written meanwhile'));
      return found;
    });
    try { expect(await purge(d)).toContain(MEMO); } finally { slow.mockRestore(); }
    expect(await d.stored(MEMO)).toBe(true);
  });

  if (!managed) it('an agent over MCP that removes its own source takes the attached files along, and removes no other', async d => {
    await sourced(d);
    const remove = (sourceId: string) => d.at.raw(async () => operationsByName.sources_remove!.handler({ ...d.at.ctx, remote: true, sourceId } as never, { id: 'work', confirm_destructive: true }));
    await said(async () => { await expect(remove('default')).rejects.toMatchObject({ code: 'not_found' }); });
    expect(await there(d)).toEqual([true, true]);
    await said(() => remove('work'));
    expect(await there(d)).toEqual([false, true]);
    expect(await owed(d)).toBe(0);
  });

  for (const needed of [false, true]) it(needed ? 'an expired archive leaves a file that the kept copy of a page in another source names' : 'an expired archive takes its attached files along', async d => {
    await sourced(d);
    await d.at.raw(async () => {
      if (needed) await d.at.engine.executeRaw(`INSERT INTO kept_pages (source_id, slug, page_id, deleted_at) VALUES ('default', 'notes/old', 999999, now())`);
      if (needed) await d.at.engine.executeRaw(`INSERT INTO kept_page_rows (kept_id, tbl, data) SELECT (SELECT max(id) FROM kept_pages), 'files', to_jsonb(f) FROM files f WHERE filename = 'memo.txt'`);
      await d.at.engine.executeRaw("UPDATE sources SET archived = true, archived_at = now() - interval '9 days', archive_expires_at = now() - interval '6 days' WHERE id = 'work'");
    });
    const expire = () => purgeExpiredSources(d.at.engine);
    await said(async () => expect((await (managed ? expire() : d.at.raw(expire))).purged).toEqual(['work']));
    expect(await there(d)).toEqual([needed, true]);
  });

  it('an upload that finds the object of a purged page while it is deleted never ends as a row without its file', async d => {
    await filled(d);
    await d.at.remove(PLAN);
    const other = d.file('again/memo.txt', 'attached');
    await d.at.raw(() => d.at.engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('work', 'work', '{}'::jsonb)`));
    const real = LocalStorage.prototype.delete;
    let upload: Promise<unknown> | undefined;
    const slow = spyOn(LocalStorage.prototype, 'delete').mockImplementation(async function (this: LocalStorage, path: string) {
      if (path === MEMO && !upload) {
        upload = operationsByName.file_upload!.handler({ ...d.at.ctx, sourceId: 'work' }, { path: other, page_slug: PLAN }).catch(error => error);
        await Bun.sleep(500);
      }
      return real.call(this, path);
    });
    try { await purge(d); await upload; } finally { slow.mockRestore(); }
    expect(upload).toBeDefined();
    const rows = await d.at.engine.executeRaw('SELECT 1 FROM files WHERE storage_path = $1', [MEMO]);
    expect(await d.stored(MEMO)).toBe(rows.length === 1);
  });

  it('of two uploads that replace a file at once, the row says what is stored', async d => {
    await filled(d);
    const real = LocalStorage.prototype.uploadFile, put = (body: string) => operationsByName.file_upload!.handler(d.at.ctx, { path: d.file(`${randomUUID()}/memo.txt`, body), page_slug: PLAN });
    let second: Promise<unknown> | undefined;
    const slow = spyOn(LocalStorage.prototype, 'uploadFile').mockImplementation(async function (this: LocalStorage, ...args: Parameters<LocalStorage['uploadFile']>) {
      await real.apply(this, args);
      if (!second) { second = put('second'); await second; }
    });
    try { await expect(put('first')).rejects.toThrow('recorded nothing'); } finally { slow.mockRestore(); }
    const bytes = await (await createStorage(d.at.ctx.config.storage as never)).download(MEMO);
    const [row] = await d.at.engine.executeRaw<{ content_hash: string }>('SELECT content_hash FROM files WHERE storage_path = $1', [MEMO]);
    expect(row!.content_hash.replace('sha256:', '')).toBe(new Bun.CryptoHasher('sha256').update(bytes).digest('hex'));
    expect(bytes.toString()).toBe('second');
  });
});
