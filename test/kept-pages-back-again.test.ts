/**
 * What the removal of a source, the next upload and `gbrain pages kept restore` do with the owner's copies of deleted pages.
 *
 * 1. Protects: a source that holds only copies is not called empty; the stored file a copy needs is not overwritten by the
 *    next page of that name; a restore that stopped halfway is finished by the next try; a long page comes back after a
 *    purge cut a claim out of its copy; under another name a page forgets its old file, and its old names stay gone.
 * 2. Fails when: copies or a file they need go without a word, or a copy can no longer be brought back.
 * 3. Real seams: delete_page, runCycle, the pages command, purge_fact, file_upload; managed writing on and off, PGLite and Postgres.
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { assessDestructiveImpact, checkDestructiveConfirmation } from '../src/core/destructive-guard.ts';
import { inspectFileUploadOwnership } from '../src/core/engine-sql/file-upload-guard.ts';
import { keptBrain, note, PAGE, PERSON, type KeptBrain } from './helpers/kept-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) for (const managed of [true, false]) {
  const it = (name: string, run: (at: KeptBrain) => Promise<void>) => test(`${backend}, managed writing ${managed ? 'on' : 'off'}: ${name}`, () => keptBrain(backend, managed, run), 240_000);
  const erase = async (at: KeptBrain, slug = PAGE) => { await at.remove(slug); await at.night(); return (await at.copies(slug))[0]!; };

  it('a source that holds only copies of deleted pages is not called empty', async at => {
    await at.put(PAGE, note('The only text there is.'));
    await erase(at);
    await at.raw(async () => { for (const sql of ["INSERT INTO sources (id, name) VALUES ('work', 'work')", "UPDATE kept_pages SET source_id = 'work'"]) await at.engine.executeRaw(sql); });
    const impact = (await assessDestructiveImpact(at.engine, 'work'))!;
    expect(impact.pageCount).toBe(0);
    expect(impact.summary).toContain('kept copies of deleted pages');
    for (const opts of [{}, { yes: true }]) expect(checkDestructiveConfirmation(impact, opts)).toContain('--confirm-destructive');
  });

  it('the stored file a copy needs is not overwritten by the next page of that name', async at => {
    const dir = mkdtempSync(join(tmpdir(), 'kept-files-')), file = join(dir, 'plan.txt'), store = join(dir, 'store');
    try {
      at.ctx.config = { ...at.ctx.config, storage: { backend: 'local', bucket: 'example', localPath: store } } as never;
      const upload = async (text: string) => { writeFileSync(file, text); return await at.call('file_upload', { path: file, page_slug: PAGE }); };
      await at.put(PAGE, note('The plan.'));
      await upload('signed, first');
      const copy = await erase(at);
      await at.put(PAGE, note('Another plan.'));
      expect(await upload('another file').then(() => 'uploaded', (error: Error) => error.message)).toContain('nothing was uploaded');
      // A login that can't see the copies may not overwrite a page's file either; other files stay its own.
      const role = `kept_blind_${randomUUID().slice(0, 8)}`, path = `${PAGE}/plan.txt`;
      const target = { storagePath: path, sourceId: 'default', pageSlug: PAGE as string | null, targetPageId: await at.id(PAGE), filename: 'plan.txt', remote: false };
      const kind = async (pageSlug: string | null) => (await at.raw(() => at.engine.transaction(async tx => {
        for (const sql of [`CREATE ROLE ${role} BYPASSRLS`, `GRANT SELECT ON files, pages TO ${role}`, ...(pageSlug ? [] : ['UPDATE files SET page_slug = NULL']), `SET LOCAL ROLE ${role}`]) await tx.executeRaw(sql);
        const { kind } = await inspectFileUploadOwnership(tx, { ...target, pageSlug });
        for (const sql of ['RESET ROLE', `DROP OWNED BY ${role}`, `DROP ROLE ${role}`, `UPDATE files SET page_slug = '${PAGE}'`]) await tx.executeRaw(sql);
        return kind;
      })));
      expect([await kind(PAGE), await kind(null)]).toEqual(managed ? ['free', 'free'] : ['conflict', 'owned']);
      await at.cli('kept', 'restore', String(copy.id), '--to', 'notes/plan-old');
      expect(await at.engine.executeRaw('SELECT page_slug FROM files')).toEqual([{ page_slug: 'notes/plan-old' }]);
      expect(readFileSync(join(store, PAGE, 'plan.txt'), 'utf8')).toBe('signed, first');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('an upload works where the copies cannot be read', async at => {
    const dir = mkdtempSync(join(tmpdir(), 'kept-files-')), file = join(dir, 'plan.txt');
    try {
      at.ctx.config = { ...at.ctx.config, storage: { backend: 'local', bucket: 'example', localPath: join(dir, 'store') } } as never;
      writeFileSync(file, 'loose');
      const upload = () => at.call('file_upload', { path: file });
      await upload();
      await at.raw(() => at.engine.executeRaw('ALTER TABLE kept_page_rows RENAME TO kept_page_rows_elsewhere'));
      await upload();
      expect(await at.engine.executeRaw('SELECT page_id FROM files')).toEqual([{ page_id: null }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('a restore that stopped halfway is not called restored, and the next try finishes it', async at => {
    await at.put(PAGE, note('The plan.'));
    const copy = await erase(at), file = join(at.root, `${PAGE}.md`);
    const block = async (on: boolean) => {
      if (!managed) await at.raw(() => at.engine.executeRaw("UPDATE sources SET archived = $1 WHERE id = 'default'", [on]));
      else if (on) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, 'Somebody else wrote this.\n'); } else rmSync(file);
    };
    await block(true);
    await expect(at.cli('kept', 'restore', String(copy.id))).rejects.toThrow();
    expect((await at.cli('kept', PAGE)).kept[0].restored_at).toBeNull();
    // Its attachments are bound to the page that is half back: under another name it would come back without them.
    await expect(at.cli('kept', 'restore', String(copy.id), '--to', 'notes/plan-old')).rejects.toThrow('stopped halfway at notes/plan');
    await block(false);
    // The cleanup takes a page that stays half back too; the first copy is still the full one.
    await at.raw(async () => { for (const sql of ["UPDATE kept_pages SET restored_at = restored_at - interval '4 days'", 'UPDATE pages p SET deleted_at = k.restored_at FROM kept_pages k WHERE k.page_id = p.id']) await at.engine.executeRaw(sql); });
    await at.night();
    const copies = (await at.cli('kept', PAGE)).kept;
    expect(copies.map((k: { restored_at: string | null }) => k.restored_at)).toEqual([null, null]);
    expect(copies[1].id).toBe(copy.id);
    expect(await at.cli('kept', 'restore', String(copy.id))).toMatchObject({ slug: PAGE });
    expect((await at.engine.readPageSnapshot(PAGE, { sourceId: 'default' }))!.page.compiled_truth).toContain('The plan.');
    expect((await at.cli('kept', PAGE)).kept[1].restored_at).not.toBeNull();
  });

  it('a long page comes back after a purge cut a claim out of its copy', async at => {
    const claim = 'The vault code is QX7731 since May', filler = 'Filler words for a long page. '.repeat(45_000);
    await at.put(PERSON, '---\ntitle: Alice\ntype: person\n---\n# Alice');
    await at.put(PAGE, note(`Kept before. ${claim}. Kept after.\n\n${filler}`));
    const copy = await erase(at);
    expect(copy.rows.pages![0]!.body_storage).toBe('segmented');
    const fact = await at.raw(() => at.engine.insertFact({ fact: claim, kind: 'fact', source: 'test', entity_slug: PERSON } as never, { source_id: 'default' }));
    const dry = await at.call('purge_fact', { id: fact.id, dry_run: true });
    await at.call('purge_fact', { id: fact.id, confirm: dry.confirm_token, expected_revision: dry.expected_revision });
    await at.cli('kept', 'restore', String(copy.id));
    const [body] = await at.engine.executeRaw<{ text: string }>(`SELECT convert_from(string_agg(t.body, ''::bytea ORDER BY m.seq), 'UTF8') AS text FROM pages p JOIN page_body_manifest m ON m.page_id = p.id
      JOIN page_segment_texts t ON t.source_id = m.source_id AND t.sha256 = m.sha256 WHERE p.slug = $1 AND p.deleted_at IS NULL AND m.gen_to IS NULL AND m.staging_id IS NULL`, [PAGE]);
    expect(body!.text).toContain('Kept before. ');
    expect(body!.text).toContain('. Kept after.');
    expect(body!.text).not.toContain('QX7731');
  });

  // An old name that led to the page again would open what was made from another page of that name, private and erased since.
  it('under another name a page forgets its old file, and its old names stay gone', async at => {
    await at.put(PAGE, note('The plan.'));
    const id = await at.id(PAGE), uri = `file://${join(at.root, `${PAGE}.md`)}`;
    await at.raw(async () => {
      await at.engine.executeRaw('UPDATE pages SET source_uri = $2 WHERE id = $1', [id, uri]);
      await at.engine.executeRaw("INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('default', 'notes/first-name', $1)", [PAGE]);
    });
    const copy = await erase(at);
    await at.cli('kept', 'restore', String(copy.id), '--to', 'notes/plan-old');
    const [page] = await at.engine.executeRaw<{ source_uri: string | null }>("SELECT source_uri FROM pages WHERE slug = 'notes/plan-old' AND deleted_at IS NULL");
    expect(page!.source_uri).not.toBe(uri);
    expect(await at.engine.executeRaw("SELECT canonical_slug FROM slug_aliases WHERE alias_slug = 'notes/first-name'")).toEqual([]);
  });
}
