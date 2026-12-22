/**
 * A page purged for good stays out after the first line's indentation counts as text (#11933). An older gbrain stored,
 * hashed and purged a page without that indentation, so its tombstone holds the hash without it: the file coming back
 * must still be refused, by managed sync, by a plain import and for a page stored in segments. A purge made now holds
 * both hashes, so an older gbrain on the same brain refuses the file too.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { contentHash } from '../src/core/utils.ts';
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
const OPTS = { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true };
const tombstones = async (engine: BrainEngine) => (await engine.executeRaw<{ content_hash: string }>("SELECT content_hash FROM page_purges WHERE source_id='default' ORDER BY 1")).map(row => row.content_hash);
const live = async (engine: BrainEngine) => (await engine.executeRaw("SELECT slug FROM pages WHERE source_id='default' AND deleted_at IS NULL AND slug<>'notes/keep'")).length;

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  for (const [region, body] of Object.entries(BODIES)) {
    for (const purgedBy of ['an older gbrain', 'this gbrain, stored by an older one', 'this gbrain']) {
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
        expect(await tombstones(engine)).toContain(flushHash(content));
        if (purgedBy === 'an older gbrain') await engine.executeRaw('DELETE FROM page_purges WHERE content_hash<>$1', [flushHash(content)]);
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

    test('a page that is already there keeps its content when another page with the same words was purged', async () => {
      const content = doc(`${BODIES.text}\n\nShared.`);
      await importFromContent(engine, 'notes/kept', content, { noEmbed: true });
      await engine.executeRaw("INSERT INTO page_purges(source_id,content_hash,slug) VALUES ('default',$1,'notes/other')", [flushHash(content)]);
      expect((await importFromContent(engine, 'notes/kept', content, { noEmbed: true, forceRechunk: true })).status).toBe('imported');
    }, 60_000);
  });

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

    test('clearing the purge of one page leaves the purge of another that differs by the indentation only', async () => {
      const pages = { 'notes/flush': doc(BODIES.text.trim()), 'notes/indented': doc(BODIES.text) };
      for (const [slug, content] of Object.entries(pages)) await brain.seed(slug, content);
      for (const slug of Object.keys(pages)) expect((await brain.call('delete_page', { slug, purge: true, expected_revision: await revision(slug), request_id: randomUUID() })).isError).toBe(false);
      expect((await brain.call('unpurge_page', { slug: 'notes/indented' })).isError).toBe(false);
      await expect(brain.seed('notes/flush', pages['notes/flush'])).rejects.toThrow('purged_content');
    }, 60_000);
  });
}
