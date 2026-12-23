/**
 * A page purged for good stays out after the first line's indentation counts as text (#11933). An older gbrain stored,
 * hashed and purged a page without that indentation, so its tombstone holds the hash without it: the file coming back
 * must still be refused, by managed sync, by a plain import and for a page stored in segments. A purge made now writes
 * that same hash and no other, so an older gbrain on this brain, or on one restored from its purge mirror, refuses the
 * file too.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import { importFromContent, importFromFile } from '../src/core/import-file.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { contentHash } from '../src/core/utils.ts';
import { writePageThrough } from '../src/core/write-through.ts';
import { openAppendBrain, type AppendBrain } from './helpers/append-brain.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const SLUG = 'notes/secret';
const doc = (body: string, title = 'Secret') => `---\ntype: note\ntitle: ${title}\ntags: [door, code]\n---\n\n${body}\n`;
const BODIES = {
  text: '    vault code 4471\n    second line\n\nProse the owner purged.',
  timeline: 'Prose the owner purged.\n\n<!-- timeline -->\n\n  - 2026-01-02: vault code 4471\n  - 2026-01-03: second entry',
};
/** The hash an older gbrain stored and purged: of the text and the timeline without their first line's indentation. */
const flushHash = (content: string) => {
  const page = parseMarkdown(content, `${SLUG}.md`);
  return contentHash({ ...page, compiled_truth: page.compiled_truth.trim(), timeline: page.timeline.trim() });
};
const factRow = (rowNum: number, claim: string, context: string) => ({ rowNum, kind: 'fact' as const, claim, active: true, validFrom: '2026-09-01', validUntil: undefined,
  notability: 'high' as const, visibility: 'world' as const, context, source: 'mcp:put_page', confidence: 0.95 });
const OPTS = { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true };
const tombstones = async (engine: BrainEngine) => (await engine.executeRaw<{ content_hash: string }>("SELECT content_hash FROM page_purges WHERE source_id='default' ORDER BY 1")).map(row => row.content_hash);
const live = async (engine: BrainEngine) => (await engine.executeRaw("SELECT slug FROM pages WHERE source_id='default' AND deleted_at IS NULL AND slug<>'notes/keep'")).length;

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  for (const [region, body] of Object.entries(BODIES)) {
    for (const purgedBy of ['this gbrain, stored by an older one', 'this gbrain']) {
      test(`[${backend}] sync keeps a page purged by ${purgedBy} out when its file with an indented ${region} comes back`, () => managedBrain(async ({ engine, root, ctx }) => {
        const content = doc(body), git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
        await performManagedSync(engine, OPTS);
        if (purgedBy !== 'this gbrain') {
          const page = (await engine.getPage(SLUG, { sourceId: 'default' }))!;
          await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw("UPDATE pages SET compiled_truth=$2, timeline=$3, content_hash=$4 WHERE source_id='default' AND slug=$1",
            [SLUG, page.compiled_truth.trim(), (page.timeline ?? '').trim(), flushHash(content)]), TEST_WRITE_ATTRIBUTION));
        }
        const revision = (await engine.readPageSnapshot(SLUG, { sourceId: 'default' }))!.revision;
        await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: SLUG, purge: true, request_id: randomUUID(), expected_revision: revision } });
        await settleManagedGitEffects(engine);
        expect(await tombstones(engine)).toEqual([flushHash(content)]);
        git('add', '-A'); git('commit', '-qm', 'the purge removed the file');
        await performManagedSync(engine, OPTS);
        writeFileSync(join(root, `${SLUG}.md`), content);
        git('add', '-A'); git('commit', '-qm', 'the file comes back');
        await performManagedSync(engine, OPTS);
        expect(await live(engine)).toBe(0);
        expect((await engine.executeRaw<{ code: string }>("SELECT completed_keys->0->>'code' AS code FROM op_checkpoints WHERE op='sync-hold'")).map(row => row.code)).toEqual(['purged_content']);
      }, { databaseUrl, setup: ({ root }) => {
        const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
        mkdirSync(join(root, 'notes'));
        writeFileSync(join(root, `${SLUG}.md`), doc(body)); writeFileSync(join(root, 'notes/keep.md'), doc('Keep.', 'Keep'));
        git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'pages');
      } }), 180_000);
    }
  }

  test.each(['small', 'large'])(`[${backend}] sync holds only the file of a %s page an older gbrain hashed and purged with its indentation`, size => managedBrain(async ({ engine, root }) => {
    const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
    const content = doc(size === 'large' ? `${BODIES.text}\n\n${'A long line of prose about widgets.\n\n'.repeat(35_000)}End.` : BODIES.text);
    await performManagedSync(engine, OPTS);
    await engine.executeRaw("INSERT INTO page_purges(source_id,content_hash,slug) VALUES ('default',$1,$2)", [contentHash(parseMarkdown(content, `${SLUG}.md`), true), SLUG]);
    writeFileSync(join(root, 'notes/a.md'), doc('First.', 'A')); writeFileSync(join(root, `${SLUG}.md`), content); writeFileSync(join(root, 'notes/z.md'), doc('Last.', 'Z'));
    git('add', '-A'); git('commit', '-qm', 'the file comes back between two others');
    await performManagedSync(engine, OPTS);
    expect((await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id='default' AND deleted_at IS NULL ORDER BY 1")).map(row => row.slug)).toEqual(['notes/a', 'notes/keep', 'notes/z']);
    expect((await engine.executeRaw<{ code: string }>("SELECT completed_keys->0->>'code' AS code FROM op_checkpoints WHERE op='sync-hold'")).map(row => row.code)).toEqual(['purged_content']);
  }, { databaseUrl, setup: ({ root }) => {
    const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
    mkdirSync(join(root, 'notes'));
    writeFileSync(join(root, 'notes/keep.md'), doc('Keep.', 'Keep'));
    git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'pages');
  } }), 180_000);

  describe(`[${backend}] an import on a brain gbrain does not manage`, () => {
    let engine: BrainEngine, close: () => Promise<void>;
    beforeAll(async () => {
      if (databaseUrl) ({ engine, close } = await isolatedPersistencePostgres(databaseUrl));
      else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
      await engine.setConfig('pages.segmented_storage', 'on');
    }, 120_000);
    afterAll(() => close?.());
    const long = Array.from({ length: 30_000 }, (_, i) => `Line ${i} of a long page about widgets.`).join('\n\n');
    test.each([['text', BODIES.text], ['timeline', BODIES.timeline], ['large text', `${BODIES.text}\n\n${long}`], ['large timeline', `${long}\n\n${BODIES.timeline}`]])('refuses a page whose purge holds the hash without the indentation: %s', async (name, body) => {
      const slug = `notes/${name.replace(' ', '-')}`, content = doc(body, name);
      await engine.executeRaw("INSERT INTO page_purges(source_id,content_hash,slug) VALUES ('default',$1,$2)", [flushHash(content), slug]);
      await expect(importFromContent(engine, slug, content, { noEmbed: true })).rejects.toThrow('purged_content');
      expect(await engine.getPage(slug, { sourceId: 'default' })).toBeNull();
      expect((await importFromContent(engine, slug, content.replace('4471', '9982'), { noEmbed: true })).status).toBe('imported');
      expect((await engine.executeRaw<{ body_storage: string }>("SELECT body_storage FROM pages WHERE source_id='default' AND slug=$1", [slug]))[0]!.body_storage).toBe(name.startsWith('large') ? 'segmented' : 'inline');
    }, 120_000);
  });

  describe(`[${backend}] a fact that goes with the purge of the page it came from`, () => {
    const SECRET = 'The vault code is 4471';
    test.each(['', '    '].flatMap(stored => ['small', 'large'].flatMap(size => ['committed', 'not committed'].map(state => [stored, size, state] as const))))('leaves a file whose first line is indented differently than the stored page (%j, %s page, file %s)', async (stored, size, state) => {
      const repo = mkdtempSync(join(tmpdir(), 'gbrain-purge-11933-')), git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
      let engine: BrainEngine, close: () => Promise<void>;
      if (databaseUrl) ({ engine, close } = await isolatedPersistencePostgres(databaseUrl));
      else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
      try {
        git('init', '-q');
        await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [repo]);
        await engine.setConfig('pages.segmented_storage', 'on');
        for (const slug of ['meetings/a', 'meetings/b']) await engine.putPage(slug, { type: 'meeting', title: slug, compiled_truth: `Notes of ${slug}.`, timeline: '', frontmatter: {} }, { sourceId: 'default' });
        const slug = 'companies/acme-example', path = join(repo, `${slug}.md`);
        const body = `${stored}code line\n\n${'A line of prose about widgets. '.repeat(size === 'large' ? 40_000 : 3)}\n\n## Facts\n\n${renderFactsTable([factRow(1, SECRET, 'meetings/a'), factRow(2, 'Acme was founded in 2019', 'owner note')])}`;
        await importFromContent(engine, slug, `---\ntype: company\ntitle: Acme\n---\n\n${body}\n`, { noEmbed: true, sourceId: 'default' });
        await runExtractFacts(engine, { sourceId: 'default', slugs: [slug], deferEmbedding: true });
        await writePageThrough(engine, slug, { sourceId: 'default' });
        writeFileSync(path, readFileSync(path, 'utf8').replace(`\n${stored}code line\n`, '\n  code line\n'));
        if (state === 'committed') { git('add', '-A'); git('commit', '-qm', 'pages'); }
        const id = async (sql: string, value: string) => Number((await engine.executeRaw<{ id: number }>(sql, [value]))[0]!.id);
        const page = (of: string) => id('SELECT id FROM pages WHERE slug=$1', of).then(id => ({ table: 'pages' as const, id }));
        await recordDerivationInputs(engine, { table: 'facts', id: await id('SELECT id FROM facts WHERE fact=$1', SECRET), sourceId: 'default' }, [await page('meetings/a'), await page('meetings/b')]);
        await engine.softDeletePage('meetings/a', { sourceId: 'default' });
        await engine.executeRaw("UPDATE pages SET deleted_at=now()-interval '96 hours' WHERE slug='meetings/a'");
        await purgeDeletedPagesCoordinated(engine, 0);
        expect(readFileSync(path, 'utf8')).toContain('Acme was founded in 2019');
        expect(readFileSync(path, 'utf8')).not.toContain(SECRET);
        await importFromFile(engine, path, `${slug}.md`, { noEmbed: true, sourceId: 'default' });
        await runExtractFacts(engine, { sourceId: 'default', slugs: [slug], deferEmbedding: true });
        expect(await engine.executeRaw('SELECT id FROM facts WHERE fact=$1 AND expired_at IS NULL', [SECRET])).toEqual([]);
        expect(await engine.executeRaw('SELECT id FROM content_chunks WHERE strpos(chunk_text,$1)>0', [SECRET])).toEqual([]);
      } finally { await close(); rmSync(repo, { recursive: true, force: true }); }
    }, 120_000);
  });

  test.each(['', '    '].flatMap(stored => ['committed', 'not committed'].map(state => [stored, state] as const)))(`[${backend}] forgetting a fact takes it out of a file whose first line is indented differently than the stored page (%j, file %s)`, async (stored, state) => {
    const brain = await openAppendBrain(backend, { repo: true }), root = brain.root!, git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
    try {
      const slug = `companies/acme-${state.replace(' ', '-')}`, fact = 'The vault code is 4471', path = join(root, `${slug}.md`);
      const body = `code line\n\nProse.\n\n## Facts\n\n${renderFactsTable([factRow(1, fact, 'owner note'), factRow(2, 'Acme was founded in 2019', 'owner note')])}`;
      await brain.seed(slug, `---\ntype: company\ntitle: Acme\n---\n\n${stored}${body}\n`);
      await runExtractFacts(brain.engine, { sourceId: 'default', slugs: [slug], deferEmbedding: true });
      mkdirSync(join(root, 'companies'), { recursive: true });
      writeFileSync(path, `---\ntype: company\ntitle: Acme\n---\n\n  ${body}\n`);
      git('init', '-q');
      if (state === 'committed') { git('add', '-A'); git('commit', '-qm', 'page'); }
      const [{ id }] = await brain.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 AND source_markdown_slug=$2', [fact, slug]) as [{ id: number }];
      const forgotten = await brain.call('forget', { id: String(id), request_id: randomUUID() });
      expect([forgotten.isError, JSON.stringify(forgotten.body)]).toEqual([false, expect.anything()]);
      await settleManagedGitEffects(brain.engine);
      const file = readFileSync(path, 'utf8');
      expect(file).toContain('Acme was founded in 2019');
      expect(file.split('\n').filter(line => line.includes(fact) && !line.includes('~~'))).toEqual([]);
    } finally { await brain.close(); }
  }, 60_000);

  describe(`[${backend}] a stored page and its purge`, () => {
    let brain: AppendBrain;
    beforeAll(async () => { brain = await openAppendBrain(backend); }, 120_000);
    afterAll(() => brain.close(), 60_000);
    const revision = async (slug: string) => (await brain.engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
    const long = Array.from({ length: 30_000 }, (_, i) => `Line ${i} of a long page about widgets.`).join('\n\n');

    test.each([['text', `${BODIES.text}\n\n${long}`], ['timeline', `${long}\n\n${BODIES.timeline}`]])('an edit of a large page that starts its %s indented cannot rebuild a purged page', async (name, body) => {
      const slug = `notes/edited-${name}`, content = doc(body).replace('type: note', 'type: note\ntrust_tier: agent_written');
      await brain.engine.executeRaw("INSERT INTO page_purges(source_id,content_hash,slug) VALUES ('default',$1,'notes/purged')", [flushHash(content)]);
      await brain.seed(slug, content.replace('Line 700 of', 'PLACEHOLDER of'));
      const edit = async (new_text: string) => brain.call('edit_page', { slug, expected_revision: await revision(slug), edits: [{ old_text: 'PLACEHOLDER of', new_text }], request_id: randomUUID() });
      const before = await brain.body(slug);
      expect(before.storage).toBe('segmented');
      const refused = await edit('Line 700 of');
      expect([refused.isError, JSON.stringify(refused.body)]).toEqual([true, expect.stringContaining('purged')]);
      expect(await brain.body(slug)).toEqual(before);
      expect((await edit('Another line of')).isError).toBe(false);
    }, 120_000);

    test('an edit of a large page cannot rebuild a page an older gbrain hashed and purged with its indentation', async () => {
      const slug = 'notes/purged-exact', text = `${BODIES.text}\n\n${long}`, tagged = doc(text).replace('type: note', 'type: note\ntrust_tier: agent_written');
      const exact = contentHash(parseMarkdown(tagged, `${slug}.md`), true);
      expect(exact).not.toBe(flushHash(tagged));
      await brain.engine.executeRaw("INSERT INTO page_purges(source_id,content_hash,slug) VALUES ('default',$1,'notes/purged')", [exact]);
      await brain.seed(slug, tagged.replace('    vault code 4471', 'PLACEHOLDER'));
      const edit = async (new_text: string) => brain.call('edit_page', { slug, expected_revision: await revision(slug), edits: [{ old_text: 'PLACEHOLDER', new_text }], request_id: randomUUID() });
      const before = await brain.body(slug);
      expect(before.storage).toBe('segmented');
      const refused = await edit('    vault code 4471');
      expect([refused.isError, JSON.stringify(refused.body)]).toEqual([true, expect.stringContaining('purged')]);
      expect(await brain.body(slug)).toEqual(before);
      await expect(brain.seed('notes/purged-exact-import', tagged)).rejects.toThrow('purged_content');
      expect((await edit('    vault code 9982')).isError).toBe(false);
    }, 120_000);

    test('a small page an older gbrain hashed and purged with its indentation stays out', async () => {
      const page = { type: 'note' as const, title: 'Exact', compiled_truth: BODIES.text, timeline: '', frontmatter: {} };
      await brain.engine.executeRaw("INSERT INTO page_purges(source_id,content_hash,slug) VALUES ('default',$1,'notes/purged-small')", [contentHash(page, true)]);
      await expect(brain.engine.putPage('notes/purged-small', page, { sourceId: 'default' })).rejects.toThrow('purged_content');
      await expect(brain.seed('notes/purged-small', '---\ntype: note\ntitle: Exact\n---\n\n' + BODIES.text)).rejects.toThrow('purged_content');
      await brain.engine.putPage('notes/purged-small', { ...page, compiled_truth: page.compiled_truth.trim() }, { sourceId: 'default' });
    }, 60_000);

    test('purging a large page an older gbrain hashed with its indentation keeps its file out', async () => {
      const slug = 'notes/live-exact', content = doc(`${BODIES.text}\n\n${long}\n\nLive.`);
      await brain.seed(slug, content);
      const exact = contentHash(parseMarkdown(content, `${slug}.md`), true);
      await brain.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw("UPDATE pages SET content_hash=$2 WHERE slug=$1", [slug, exact]), TEST_WRITE_ATTRIBUTION));
      expect((await brain.call('delete_page', { slug, purge: true, expected_revision: await revision(slug), request_id: randomUUID() })).isError).toBe(false);
      expect(await tombstones(brain.engine)).toEqual(expect.arrayContaining([exact, flushHash(content)]));
      await expect(brain.seed(slug, content)).rejects.toThrow('purged_content');
    }, 120_000);

    test('a page that is indented differently from a purged one is refused, and clearing the purge lets both in', async () => {
      const pages = { 'notes/flush': doc(BODIES.text.trim(), 'Twin'), 'notes/indented': doc(BODIES.text, 'Twin') };
      await brain.seed('notes/indented', pages['notes/indented']);
      expect((await brain.call('delete_page', { slug: 'notes/indented', purge: true, expected_revision: await revision('notes/indented'), request_id: randomUUID() })).isError).toBe(false);
      for (const [slug, content] of Object.entries(pages)) await expect(brain.seed(slug, content)).rejects.toThrow('purged_content');
      expect((await brain.call('unpurge_page', { slug: 'notes/indented' })).isError).toBe(false);
      for (const [slug, content] of Object.entries(pages)) await brain.seed(slug, content);
    }, 60_000);
  });
}
