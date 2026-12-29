/**
 * `gbrain post-upgrade` makes pages searchable again that an older gbrain hid because they matched a built-in junk
 * pattern (src/core/junk-quarantine-release.ts). The fixture is a page saved while junk was hidden: a `quarantine`
 * marker, zero chunks, and a content hash that a later import of the same text matches, so nothing else re-chunks it.
 *
 * Protects: the page's text, tags and visibility survive and its text is found again; a page hidden by the operator's own
 * list stays hidden, and so does a code page; the operator's choice to hide or refuse junk leaves every page alone; a second run writes nothing;
 * a run that hits its deadline continues on the next one. Runs unmanaged and on a managed brain.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { releaseJunkQuarantine } from '../src/core/junk-quarantine-release.ts';
import { isQuarantined, QUARANTINE_KEY } from '../src/core/quarantine.ts';
import { beliefBrain, beliefEngineCase } from './helpers/belief-ledger.ts';
import { testBackends } from './helpers/test-backends.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

const WORD = 'zebracornflower';
const text = (title: string, extra = '') => `---\ntitle: '${title}'\ntype: note\ntags: [building]\n${extra}---\n\nMy ${WORD} notes on the building.\n`;
const frontmatter = async (engine: BrainEngine, slug: string) => (await engine.getPage(slug, { sourceId: 'default' }))!.frontmatter as Record<string, unknown>;
const hits = async (engine: BrainEngine) => (await engine.searchKeyword(WORD, { limit: 20 })).map(hit => hit.slug).sort();
const HIDE = 'content_sanity.junk_disposition';

let shared: PGLiteEngine;
beforeAll(async () => {
  shared = new PGLiteEngine();
  await shared.connect({});
  await shared.initSchema();
});
afterAll(async () => { await shared.disconnect(); });
beforeEach(async () => { await resetPgliteState(shared); });
const unmanaged = (run: (engine: BrainEngine) => Promise<void>) => run(shared);

async function hidden(engine: BrainEngine, slug: string, content = text('404')): Promise<void> {
  await engine.setConfig(HIDE, 'quarantine');
  expect((await importFromContent(engine, slug, content, { noEmbed: true })).quarantined).toBe(true);
  await engine.unsetConfig(HIDE);
}

describe('releaseJunkQuarantine', () => {
  test('an import of the same text leaves the page hidden; the release makes it searchable and otherwise unchanged', () => unmanaged(async engine => {
    await hidden(engine, 'notes/building', text('404', 'visibility: private\n'));
    expect((await importFromContent(engine, 'notes/building', text('404', 'visibility: private\n'), { noEmbed: true })).status).toBe('skipped');
    expect(await hits(engine)).toEqual([]);
    const before = (await engine.getPage('notes/building'))!;

    expect(await releaseJunkQuarantine(engine)).toEqual({ released: 1, failed: [], remaining: 0 });

    const after = (await engine.getPage('notes/building'))!;
    expect(await hits(engine)).toEqual(['notes/building']);
    expect([after.title, after.compiled_truth, after.frontmatter.visibility, await engine.getTags('notes/building')]).toEqual([before.title, before.compiled_truth, 'private', ['building']]);
    expect(isQuarantined(after.frontmatter)).toBe(false);
    expect(await releaseJunkQuarantine(engine)).toEqual({ released: 0, failed: [], remaining: 0 });
  }));

  test('managed: a page that came from the user\'s own file keeps its tier, its origin and its file\'s frontmatter', () => managedBrain(async ({ engine, root }) => {
    await engine.setConfig(HIDE, 'quarantine');
    writeFileSync(join(root, 'note.md'), text('404'));
    git(root, 'add', '--', 'note.md'); git(root, 'commit', '-q', '-m', 'note');
    await performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
    await engine.unsetConfig(HIDE);
    const read = async () => (await engine.executeRaw<Record<string, unknown>>("SELECT trust_tier, write_origin, source_kind, ingested_via FROM pages WHERE slug = 'note'"))[0]!;
    const before = await read();
    expect(before.trust_tier).toBe('operator_curated');
    expect(isQuarantined(await frontmatter(engine, 'note'))).toBe(true);

    expect(await releaseJunkQuarantine(engine)).toEqual({ released: 1, failed: [], remaining: 0 });

    await settleManagedGitEffects(engine);
    expect(await read()).toEqual(before);
    expect(Object.keys(await frontmatter(engine, 'note'))).toEqual([]);
    const file = readFileSync(join(root, 'note.md'), 'utf8');
    expect(file).toBe(text('404'));
    expect(git(root, 'log', '--oneline').trim().split('\n')).toHaveLength(2);
    expect(file).not.toContain('source_kind');
    expect(file).not.toContain('quarantine:');
  }, { setup: ({ root }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); } }), 120_000);

  test('a page hidden for another reason stays hidden, and so does every page while the operator hides or refuses junk', () => unmanaged(async engine => {
    await hidden(engine, 'notes/building');
    await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, content_hash) VALUES ('notes/listed', 'default', 'note', 'Listed', $1, $2::jsonb, 'x')`,
      [`My ${WORD} list.`, JSON.stringify({ [QUARANTINE_KEY]: { reason: 'literal_substring', detail: 'auth_wall', assessed_at: '2026-01-01T00:00:00.000Z' } })]);
    await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, page_kind, title, compiled_truth, frontmatter, content_hash) VALUES ('code/block-page', 'default', 'code', 'code', 'Block page', $1, $2::jsonb, 'y')`,
      ['export const ray = 1;', JSON.stringify({ [QUARANTINE_KEY]: { reason: 'junk_pattern', detail: 'cloudflare_ray_id', assessed_at: '2026-01-01T00:00:00.000Z' } })]);
    for (const choice of ['quarantine', 'reject']) {
      await engine.setConfig(HIDE, choice);
      expect(await releaseJunkQuarantine(engine)).toEqual({ released: 0, failed: [], remaining: 0 });
    }
    await engine.unsetConfig(HIDE);
    expect((await releaseJunkQuarantine(engine)).released).toBe(1);
    expect(isQuarantined(await frontmatter(engine, 'notes/listed'))).toBe(true);
    expect(isQuarantined(await frontmatter(engine, 'code/block-page'))).toBe(true);
  }));

  test('a page that also matches the operator\'s own list stays hidden for that reason and is not picked up again', async () => {
    const home = mkdtempSync(join(tmpdir(), 'junk-release-'));
    mkdirSync(join(home, '.gbrain'));
    await withEnv({ GBRAIN_HOME: home }, async () => {
      await hidden(shared, 'notes/both');
      await hidden(shared, 'notes/later');
      writeFileSync(join(home, '.gbrain', 'junk-substrings.txt'), 'the first of two\n');
      await shared.executeRaw(`UPDATE pages SET compiled_truth = compiled_truth || E'\\nthe first of two\\n' WHERE slug = 'notes/both'`);

      let clock = 0;
      expect(await releaseJunkQuarantine(shared, { deadlineMs: 5, now: () => (clock += 6) })).toEqual({ released: 0, failed: [], remaining: 1 });
      expect((await frontmatter(shared, 'notes/both'))[QUARANTINE_KEY]).toMatchObject({ reason: 'literal_substring' });
      expect(await releaseJunkQuarantine(shared, { deadlineMs: 5, now: () => (clock += 6) })).toEqual({ released: 1, failed: [], remaining: 0 });
      expect(await hits(shared)).toEqual(['notes/later']);
    });
    rmSync(home, { recursive: true, force: true });
  });

  test('a run that reaches its deadline reports the rest, and the next run finishes them', () => unmanaged(async engine => {
    for (const slug of ['notes/one', 'notes/two', 'notes/three']) await hidden(engine, slug);
    let clock = 0;
    expect(await releaseJunkQuarantine(engine, { deadlineMs: 5, now: () => (clock += 6) })).toEqual({ released: 1, failed: [], remaining: 2 });
    expect(await releaseJunkQuarantine(engine)).toEqual({ released: 2, failed: [], remaining: 0 });
    expect(await hits(engine)).toEqual(['notes/one', 'notes/three', 'notes/two']);
  }));

  for (const { name, databaseUrl } of testBackends().map(beliefEngineCase)) for (const managed of [false, true]) {
    test(`${managed ? 'a managed brain publishes the release through its canonical owner' : 'an unmanaged brain'} (${name})`, () => beliefBrain(async b => {
      await b.engine.setConfig(HIDE, 'quarantine');
      await b.put('notes/building', text('404', 'visibility: private\n'));
      await b.engine.unsetConfig(HIDE);
      const before = (await b.engine.getPage('notes/building'))!;
      expect(isQuarantined(before.frontmatter)).toBe(true);
      expect(await releaseJunkQuarantine(b.engine)).toEqual({ released: 1, failed: [], remaining: 0 });
      const after = (await b.engine.getPage('notes/building'))!;
      expect(await hits(b.engine)).toEqual(['notes/building']);
      expect([after.compiled_truth, after.frontmatter.visibility, isQuarantined(after.frontmatter)]).toEqual([before.compiled_truth, 'private', false]);
    }, { managed, databaseUrl, enable: false }), 120_000);
  }
});
