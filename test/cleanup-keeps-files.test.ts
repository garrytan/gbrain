/**
 * What an upload, the removal of a source and a plain purge job may not take along.
 *
 * 1. Protects: the stored file that the kept copy of a deleted page still needs, once a new page of that name took it over;
 *    a source that holds only kept copies, when it is removed through the operation instead of the command; an archived
 *    source, when somebody queues a purge job without naming sources.
 * 2. Fails when: any of them is gone without anybody having asked for that.
 * 3. Real seams: file_upload, gbrain files upload, sources_remove, the purge job; managed writing on and off, PGLite and Postgres.
 */
import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectFileUploadOwnership } from '../src/core/engine-sql/file-upload-guard.ts';
import { makePurgeHandler } from '../src/core/minions/handlers/purge.ts';
import { keptBrain, note, PAGE, type KeptBrain } from './helpers/kept-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

const message = (run: Promise<unknown>) => run.then(() => 'done', (error: Error) => error.message);

for (const backend of testBackends()) for (const managed of [true, false]) {
  const it = (name: string, run: (at: KeptBrain) => Promise<void>) => test(`${backend}, managed writing ${managed ? 'on' : 'off'}: ${name}`, () => keptBrain(backend, managed, run), 240_000);
  const erase = async (at: KeptBrain) => { await at.remove(PAGE); await at.night(); return (await at.copies(PAGE))[0]!; };
  const withFiles = async (at: KeptBrain, run: (files: { upload(text: string): Promise<unknown>; stored(): string }) => Promise<void>) => {
    const dir = mkdtempSync(join(tmpdir(), 'kept-files-')), file = join(dir, 'plan.txt'), store = join(dir, 'store');
    try {
      at.ctx.config = { ...at.ctx.config, storage: { backend: 'local', bucket: 'example', localPath: store } } as never;
      await run({
        upload: async text => { writeFileSync(file, text); return await at.call('file_upload', { path: file, page_slug: PAGE }); },
        stored: () => readFileSync(join(store, PAGE, 'plan.txt'), 'utf8'),
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  const addSource = (at: KeptBrain, columns = '', values = '') => at.raw(() => at.engine.executeRaw(`INSERT INTO sources (id, name${columns}) VALUES ('work', 'work'${values})`));
  const sources = async (at: KeptBrain) => (await at.engine.executeRaw<{ id: string }>("SELECT id FROM sources WHERE id = 'work'")).length;

  it('a page that took over the file of a deleted page does not overwrite it', at => withFiles(at, async ({ upload, stored }) => {
    await at.put(PAGE, note('The plan.'));
    await upload('signed, first');
    const copy = await erase(at);
    await at.put(PAGE, note('Another plan.'));
    // Without a write owner the row stays behind with the copy, and the new page never gets the file.
    expect(await message(upload('signed, first'))).toContain(managed ? 'done' : 'nothing was uploaded');
    expect(await message(upload('another file'))).toContain('nothing was uploaded');
    expect(stored()).toBe('signed, first');
    const other = await inspectFileUploadOwnership(at.engine, { storagePath: `${PAGE}/plan.txt`, sourceId: 'default', pageSlug: PAGE, targetPageId: await at.id(PAGE), filename: 'plan.txt', hash: 'other', remote: true });
    expect(other.kind === 'conflict' ? other.error.message + other.error.suggestion : other.kind).toMatch(/nothing was uploaded(?!.*(kept|cop(y|ies)|deleted))/);
    if (managed) expect(await upload('signed, first')).toMatchObject({ status: 'already_exists' });
    expect(copy.rows.files).toHaveLength(1);
  }));

  it('a page that got its file back from the copy can replace it, and so can a page with a file of its own', at => withFiles(at, async ({ upload, stored }) => {
    await at.put(PAGE, note('The plan.'));
    await upload('first');
    await upload('second');
    expect(stored()).toBe('second');
    const copy = await erase(at);
    await at.cli('kept', 'restore', String(copy.id));
    await upload('third');
    expect(stored()).toBe('third');
  }));

  it('a source that holds only copies of deleted pages is not removed without a yes', async at => {
    await at.put(PAGE, note('The only text there is.'));
    await erase(at);
    await addSource(at);
    await at.raw(() => at.engine.executeRaw("UPDATE kept_pages SET source_id = 'work'"));
    const remove = (remote: boolean, params: Record<string, unknown> = {}) => at.raw(async () => {
      const { operations } = await import('../src/core/operations.ts');
      return await operations.find(op => op.name === 'sources_remove')!.handler({ ...at.ctx, remote, sourceId: 'work' } as never, { id: 'work', ...params }) as Record<string, unknown>;
    });
    expect(await message(remove(false))).toContain('1 kept copies of deleted pages');
    const told = await message(remove(true));
    expect(told).toContain('--confirm-destructive');
    expect(told).not.toMatch(/kept|cop(y|ies)|deleted/);
    expect(JSON.stringify(await remove(true, { dry_run: true }))).not.toMatch(/kept|cop(y|ies)/);
    expect(await sources(at)).toBe(1);
    expect(await remove(false, { dry_run: true })).toMatchObject({ pages_deleted: 0, kept_copies_deleted: 1 });
    await remove(false, { confirm_destructive: true });
    expect(await sources(at)).toBe(0);
  });

  it('an empty source still goes without a yes', async at => {
    await addSource(at);
    await at.raw(async () => { const { removeSource } = await import('../src/core/sources-ops.ts'); await removeSource(at.engine, { id: 'work' }); });
    expect(await sources(at)).toBe(0);
  });

  it('a purge job that names no scope leaves an archived source alone', async at => {
    await addSource(at, ', archived, archived_at, archive_expires_at', ", true, now() - interval '100 hours', now() - interval '1 hour'");
    const job = (data: Record<string, unknown>) => at.raw(() => makePurgeHandler(at.engine)({ id: 1, name: 'purge', data } as never)) as Promise<Record<string, unknown>>;
    expect(await job({ dryRun: true })).toMatchObject({ sourcesExpiredCandidates: [] });
    for (const data of [{}, { scope: 'everything' }, { scope: 'pages' }]) expect(await job(data)).toMatchObject({ sourcesPurged: [] });
    expect(await sources(at)).toBe(1);
    expect(await job({ scope: 'all', dryRun: true })).toMatchObject({ sourcesExpiredCandidates: ['work'] });
    expect(await job({ scope: 'all' })).toMatchObject({ sourcesPurged: ['work'] });
    expect(await sources(at)).toBe(0);
  });
}
