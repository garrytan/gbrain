import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findCodeDef } from '../src/commands/code-def.ts';
import { findCodeRefs } from '../src/commands/code-refs.ts';
import { importCodeFile } from '../src/core/import-file.ts';
import { importManagedFile } from '../src/core/persistence/import-mutations.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';

const source = { sourceId: 'default' };
const file = 'dispatch.ts';
const code = `export function formatRecord(label: string, sequence: number): string {
  const normalized = label.trim().toLowerCase();
  const identifier = sequence.toString().padStart(4, '0');
  return normalized + '-' + identifier;
}

export function dispatchRecord(label: string): string {
  const sequence = label.length;
  return formatRecord(label, sequence);
}
`;

function withCodePage(mirror: boolean, run: (brain: ManagedBrain, slug: string) => Promise<void>, opts: { deleted?: boolean } = {}) {
  let slug: string;
  return managedBrain(brain => run(brain, slug), { setup: async ({ engine, root }) => {
    writeFileSync(join(root, file), code);
    slug = (await importCodeFile(engine, file, code, { ...source, noEmbed: true })).slug;
    if (opts.deleted) await engine.softDeletePage(slug, source);
    if (mirror) await engine.executeRaw(`UPDATE sources SET config=config || '{"mirror_read_only":true}'::jsonb WHERE id='default'`);
  } });
}

for (const mirror of [false, true]) {
  test(`tag and untag preserve the code index in a ${mirror ? 'read-only mirror' : 'claimed checkout'}`, () =>
    withCodePage(mirror, async ({ ctx, engine, root }, slug) => {
      const snapshot = () => engine.readPageSnapshot(slug, source);
      const before = (await snapshot())!;
      const index = async () => ({
        definitions: await findCodeDef(engine, 'formatRecord', source),
        callers: await engine.getCallersOf('formatRecord', source),
        references: await findCodeRefs(engine, 'formatRecord', source),
      });
      const original = await index();
      for (const hits of Object.values(original)) expect(hits.length).toBeGreaterThan(0);

      for (const operation of ['add_tag', 'remove_tag']) {
        const result = await submitPageMutation(ctx, { operation, params: { slug, tag: 'reviewed', request_id: randomUUID() } })
          .catch(error => error);
        expect(result).toMatchObject({ state: 'committed' });
        const after = (await snapshot())!;
        expect(after.tags.includes('reviewed')).toBe(operation === 'add_tag');
        expect(await index()).toEqual(original);
        expect(after.page.content_hash).toBe(before.page.content_hash);
        expect(after.page.text_projection_revision).toBe(after.revision);
        expect(after.page.source_path).toBe(file);
        expect(readFileSync(join(root, file), 'utf8')).toBe(code);
        expect(existsSync(join(root, slug + '.md'))).toBe(false);
      }
    }), 120_000);
}

test('a timeline entry cannot replace a source file with Markdown', () =>
  withCodePage(true, async ({ ctx, engine }, slug) => {
    const result = await submitPageMutation(ctx, { operation: 'add_timeline_entry', params: {
      request_id: randomUUID(), slug, date: '2026-03-05', summary: 'Reviewed the dispatcher',
    } }).catch(error => error);
    expect(result).toMatchObject({ code: 'invalid_params', message: expect.stringContaining('source file') });
    expect(await engine.getTimeline(slug, source)).toHaveLength(0);
    expect((await findCodeDef(engine, 'formatRecord', source)).length).toBeGreaterThan(0);
  }), 120_000);

test('soft deletion hides the index entry and keeps the file available for reimport', () =>
  withCodePage(false, async ({ ctx, engine, root }, slug) => {
    const before = (await engine.readPageSnapshot(slug, source))!;
    const result = await submitPageMutation(ctx, { operation: 'delete_page', params: {
      slug, expected_revision: before.revision, request_id: randomUUID(),
    } }).catch(error => error);
    expect(result).toMatchObject({ state: 'committed', status: 'soft_deleted' });
    expect(await engine.getPage(slug, source)).toBeNull();
    const path = join(root, file);
    expect(readFileSync(path, 'utf8')).toBe(code);

    writeFileSync(path, code.replaceAll('formatRecord', 'formatBatch'));
    expect(await importManagedFile(engine, path, file, { ...source, noEmbed: true })).toMatchObject({ status: 'imported' });
    expect(await findCodeDef(engine, 'formatRecord', source)).toHaveLength(0);
    expect((await findCodeDef(engine, 'formatBatch', source)).length).toBeGreaterThan(0);
  }), 120_000);

for (const operation of ['put_page', 'capture']) {
  test(`${operation} can replace a soft-deleted code page with a note`, () =>
    withCodePage(false, async ({ ctx, engine, root }, slug) => {
      const tombstone = (await engine.readPageSnapshot(slug, { ...source, includeDeleted: true }))!;
      expect(tombstone.page.deleted_at).toBeTruthy();
      expect(await engine.readPageIndexingState(tombstone.page.id)).toMatchObject({ page_kind: 'code' });

      const content = '# Replacement note\n\nNotes about the dispatcher.';
      const result = await submitPageMutation(ctx, { operation, params: {
        slug, content, expected_revision: tombstone.revision, request_id: randomUUID(),
      } });
      expect(result).toMatchObject({ state: 'committed' });
      const live = (await engine.readPageSnapshot(slug, source))!;
      expect(live.page.id).toBe(tombstone.page.id);
      expect(live.page.compiled_truth).toContain('Notes about the dispatcher.');
      expect(await engine.readPageIndexingState(live.page.id)).toMatchObject({ page_kind: 'markdown' });
      expect(readFileSync(join(root, file), 'utf8')).toBe(code);
    }, { deleted: true }), 120_000);
}
