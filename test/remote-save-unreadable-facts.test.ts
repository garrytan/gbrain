/**
 * A remote save never deletes Facts rows gbrain could not read. Remote reads leave a table with one damaged row out
 * whole, so a read, edit, save round trip arrives without it: the save is refused, the caller is not told what the table
 * holds, and the server log names the row and line. Runs on PGLite, and on Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { mergeHiddenFactRows } from '../src/core/import-hidden-rows.ts';
import { operationsByName } from '../src/core/operations.ts';
import { performSync } from '../src/commands/sync.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const HEAD = '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|';
const row = (n: number, claim: string, visibility: string, confidence = '1.0') => `| ${n} | ${claim} | fact | ${confidence} | ${visibility} | medium | 2026-01-01 |  | chat |  |`;
const BEGIN = '<!--- gbrain:facts:begin -->', END = '<!--- gbrain:facts:end -->';
const table = (...lines: string[]) => `${BEGIN}\n${HEAD}\n${lines.join('\n')}\n${END}`;
const WORLD = row(1, 'Lives in Example City', 'world'), PRIVATE = row(2, 'Private example note', 'private');
const DAMAGED = row(3, 'Likes tea', 'world', 'very'), REPAIRED = row(3, 'Likes tea', 'world', '0.9');
const doc = (facts: string, intro = 'Intro.', section = 'body') => `---\ntype: person\ntitle: Alice Example\n---\n\n${intro}\n\n`
  + (section === 'body' ? `## Facts\n\n${facts}\n` : `<!-- timeline -->\n\n## Timeline\n\n- **2026-01-01** | Met at Example Hall\n\n## Facts\n\n${facts}\n`);
const SLUG = 'people/alice-example';

for (const backend of testBackends()) describe(`remote saves over an unreadable Facts table (${backend})`, () => {
  let engine: BrainEngine, close: () => Promise<void>, home: string;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'unreadable-facts-'));
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
  }, 120_000);
  afterAll(async () => { await close(); rmSync(home, { recursive: true, force: true }); });
  beforeEach(async () => { await engine.executeRaw('DELETE FROM pages'); });

  const stored = async (slug = SLUG) => {
    const page = (await engine.getPage(slug, { sourceId: 'default' }))!;
    return `${page.compiled_truth}\n${page.timeline ?? ''}`;
  };
  const save = (content: string, remote: boolean) => importFromContent(engine, SLUG, content, { noEmbed: true, sourceId: 'default', remote })
    .then(result => ({ saved: result.status === 'imported', error: '' }), error => ({ saved: false, error: `${error.canonicalCode} ${error.message} ${error.suggestion}` }));
  const over = async (before: string, after: string, remote = true) => {
    expect(await save(before, false)).toMatchObject({ saved: true });
    const text = await stored();
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await save(after, remote);
      if (!result.saved) expect(await stored()).toBe(text);
      return { ...result, log: warn.mock.calls.flat().join('\n') };
    } finally { warn.mockRestore(); }
  };

  for (const section of ['body', 'timeline']) test(`a save that leaves the table out is refused (${section})`, async () => {
    const result = await over(doc(table(WORLD, PRIVATE, DAMAGED), 'Intro.', section), doc('', 'Intro, edited.', section));
    expect(result.error).toContain('gbrain cannot read the Facts table');
    expect(result.error).toContain('Ask the owner to repair the table');
    expect(result.error).not.toMatch(/Private example|Likes tea|row 3|line \d/);
    expect(result.log).toContain(`Refused a save of ${SLUG} (source default)`);
    expect(result.log).toContain(`in the facts fence (${section}), row 3, column confidence, at line ${section === 'body' ? 10 : 12}.`);
    expect(result.log).toContain(`gbrain repair fences --source default --slug ${SLUG}`);
    expect(result.log).not.toMatch(/Private example|Likes tea/);
  }, 60_000);

  test('a save that keeps only the rows it can read, or drops a line inside the table, is refused', async () => {
    expect(await over(doc(table(WORLD, PRIVATE, DAMAGED)), doc(table(WORLD, PRIVATE)))).toMatchObject({ saved: false });
    expect(await over(doc(table(WORLD, 'A line of my own', DAMAGED)), doc(table(WORLD, REPAIRED)))).toMatchObject({ saved: false });
    expect(await over(doc(table(WORLD, DAMAGED, row(4, 'Likes tea', 'private'))), doc(table(WORLD, REPAIRED)))).toMatchObject({ saved: false });
  }, 60_000);

  test('a row on the same line as a marker is not lost', async () => {
    const lost = 'Private example note';
    const beside = [`${BEGIN}\n${HEAD}\n${row(1, lost, 'private', 'very')}${END}`, `${BEGIN}${row(1, lost, 'private')}\n${HEAD}\n${WORLD}\n${END}`, `${BEGIN}\n${HEAD}\n${DAMAGED}\nA line of my own ${END}`];
    for (const facts of beside) expect(await over(doc(facts), doc('', 'Intro, edited.'))).toMatchObject({ saved: false });
    expect(await over(doc(beside[2]!, 'Intro, second.'), doc(table(REPAIRED)))).toMatchObject({ saved: false });
    expect(await over(doc(beside[0]!, 'Intro, third.'), doc(table(row(1, lost, 'private')), 'Intro, repaired.'))).toMatchObject({ saved: true });
    expect(await stored()).toContain(lost);
  }, 60_000);

  test('a repair that fills in the missing cells of a row is saved, and one that rejoins a split claim is not', async () => {
    const short = '| 1 | Example claim | fact | 1.0 | private | medium |', split = '| 1 | Tea | coffee | fact | 1.0 | private | medium | 2026-01-01 |  | chat |  |';
    expect(await over(doc(table(short)), doc(''))).toMatchObject({ saved: false });
    expect(await over(doc(table(short), 'Intro, second.'), doc(table(row(1, 'Example claim', 'private')), 'Intro, repaired.'))).toMatchObject({ saved: true });
    // A stray pipe in the claim: with all its last cells, without one, and without three.
    for (const [i, cells] of [split, split.replace(/  \|$/, ''), '| 1 | Tea | coffee | fact | 1 | private | medium |', '| 1 | Tea | coffee | fact | very | private | medium | 2026-01-01 |  | chat |'].entries()) {
      expect(await over(doc(table(cells), `Intro ${i}.`), doc(table(row(1, 'Tea', 'private')), 'Intro, again.'))).toMatchObject({ saved: false });
    }
  }, 60_000);

  test('a repair that changes another cell of a row it could not read is refused', async () => {
    const before = [WORLD, PRIVATE, DAMAGED], changed = [row(2, 'Private example note', 'world'), row(5, 'Private example note', 'private'), PRIVATE.replace(' chat ', ' other '), PRIVATE.replace('Private example note', '~~Private example note~~')];
    for (const [i, other] of changed.entries()) expect(await over(doc(table(...before), `Intro ${i}.`), doc(table(WORLD, other, REPAIRED), 'Intro, repaired.'))).toMatchObject({ saved: false });
    expect(await over(doc(table(...before), 'Intro, last.'), doc(table(WORLD, PRIVATE, REPAIRED, row(4, 'A new fact', 'world')), 'Intro, repaired.'))).toMatchObject({ saved: true });
  }, 60_000);

  test('a table with no end marker hides the rest of the page, so a save without it is refused', async () => {
    expect(await over(doc(`${BEGIN}\n${HEAD}\n${WORLD}\n${PRIVATE}\n\nThe rest | of the page.`), doc(''))).toMatchObject({ saved: false });
  }, 60_000);

  test('the table sent back unchanged, or repaired, is saved', async () => {
    const unreadable = table(WORLD, PRIVATE, DAMAGED);
    expect(await over(doc(unreadable), doc(unreadable, 'Intro, edited.'))).toMatchObject({ saved: true });
    expect(await stored()).toContain(unreadable);
    expect(await over(doc(unreadable), doc(table(WORLD, PRIVATE, REPAIRED), 'Intro, repaired.'))).toMatchObject({ saved: true });
    expect(await stored()).toContain(REPAIRED);
  }, 60_000);

  test('a new table that cannot be read never replaces a private row', async () => {
    const result = await over(doc(table(WORLD, PRIVATE)), doc(table(WORLD, DAMAGED), 'Intro, edited.'));
    expect(result.error).toContain('row 3, column confidence');
    expect(result.error).not.toContain('Private example');
    expect(await over(doc(table(WORLD)), doc(table(WORLD, DAMAGED), 'Intro, new.'))).toMatchObject({ saved: true });
  }, 60_000);

  test('a line of your own in a table that reads otherwise is not lost to a damaged table, and a repair that keeps the line is saved', async () => {
    const NOTE = 'A line of my own';
    expect(await over(doc(table(WORLD, NOTE)), doc(table(WORLD, DAMAGED), 'Intro, edited.'))).toMatchObject({ saved: false });
    expect(await stored()).toContain(NOTE);
    expect(await over(doc(table(WORLD, NOTE, DAMAGED), 'Intro, second.'), doc(table(WORLD, NOTE, REPAIRED), 'Intro, repaired.'))).toMatchObject({ saved: true });
    expect(await stored()).toContain(`${WORLD}\n${NOTE}\n${REPAIRED}`);
  }, 60_000);

  test('text after a table marker quoted in code, which reads leave out, is not lost', async () => {
    const quoted = `The marker \`${BEGIN}\` starts a table.\n\nHidden example text.\n\n${END}`;
    expect(await over(doc(quoted), doc('The marker.', 'Intro, edited.'))).toMatchObject({ saved: false });
  }, 60_000);

  test('a page too large to read back whole is refused when its table has rows the writer may not see', async () => {
    await engine.setConfig('pages.segmented_storage', 'on');
    try {
      const filler = 'A made-up line of a long page.\n'.repeat(40_000);
      for (const [facts, refused] of [[table(WORLD, PRIVATE), true], [table(WORLD, DAMAGED), true], [table(WORLD, 'A line of my own'), true], [table(WORLD), false]] as const) {
        await engine.executeRaw('DELETE FROM pages');
        expect(await save(doc(facts, filler), false)).toMatchObject({ saved: true });
        const page = (await engine.getPage(SLUG, { sourceId: 'default' }))!;
        expect(page.body_storage).toBe('segmented');
        const merged = mergeHiddenFactRows(engine, SLUG, { compiled_truth: 'Short.', timeline: '' }, page);
        if (refused) await expect(merged).rejects.toMatchObject({ code: 'page_body_segmented' });
        else expect(await merged).toEqual({ count: 0, renumbered: 0 });
      }
    } finally { await engine.setConfig('pages.segmented_storage', 'off'); }
  }, 60_000);

  test('the server log names the damaged cell on a page whose table has an entity column', async () => {
    const head = HEAD.replace(' context |\n', ' context | entity |\n').replace(/\|$/, '|--------|');
    const facts = `${BEGIN}\n${head}\n${WORLD} people/zed-example |\n${DAMAGED} people/zed-example |\n${END}`, slug = 'memory/unattributed';
    await importFromContent(engine, slug, doc(facts), { noEmbed: true, sourceId: 'default', remote: false });
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(importFromContent(engine, slug, doc('', 'Intro, edited.'), { noEmbed: true, sourceId: 'default', remote: true })).rejects.toThrow('cannot read the Facts table');
      expect(warn.mock.calls.flat().join('\n')).toContain('row 3, column confidence');
    } finally { warn.mockRestore(); }
  }, 60_000);

  test('a save on the brain host, and a page whose table reads show in full, are saved as before', async () => {
    expect(await over(doc(table(WORLD, PRIVATE, DAMAGED)), doc('', 'Intro, edited.'), false)).toMatchObject({ saved: true });
    expect(await stored()).not.toContain('Private example note');
    expect(await over(doc(`${WORLD}\n${END}`), doc('', 'Intro, again.'))).toMatchObject({ saved: true });
    expect(await over(doc(table(WORLD, PRIVATE)), doc(table(row(1, 'Lives in Sample City', 'world')), 'Intro, last.'))).toMatchObject({ saved: true });
    expect(await stored()).toContain('Private example note');
  }, 60_000);

  // With a checkout and no owner, Postgres refuses every operation write before it reads the page, so its page has no file.
  for (const kind of backend === 'pglite' ? ['file', 'database'] : ['database']) test(`get_page, edit, put_page is refused and changes nothing (${kind})`, () => withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
    const unreadable = table(WORLD, PRIVATE, DAMAGED), root = join(home, 'content'), file = join(root, `${SLUG}.md`);
    if (kind === 'file') {
      mkdirSync(join(root, 'people'), { recursive: true });
      writeFileSync(file, doc(unreadable));
      durableGitRepo(root, ['.']);
      await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
      await performSync(engine, { sourceId: 'default', repoPath: root, noPull: true, noEmbed: true } as never);
    } else {
      await engine.executeRaw("UPDATE sources SET local_path=NULL WHERE id='default'");
      expect(await save(doc(unreadable), false)).toMatchObject({ saved: true });
    }
    const texts = async () => [await stored(), ...(kind === 'file' ? [readFileSync(file, 'utf8')] : [])];
    const ctx = { engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: 'default', remote: true, dryRun: false, logger: { info() {}, warn() {}, error() {} } };
    const call = (name: string, params: Record<string, unknown>) => operationsByName[name]!.handler(ctx as never, { request_id: randomUUID(), ...params }) as Promise<any>;
    const read = await call('get_page', { slug: SLUG, include_content: true });
    expect(JSON.stringify(read)).not.toMatch(/Private example note|Lives in Example City/);
    const refused = await call('put_page', { slug: SLUG, content: doc('', 'Intro, edited.'), expected_revision: read.revision }).catch(error => error);
    expect(`${refused.code}: ${refused.message}`).toContain(`invalid_params: gbrain cannot read the Facts table stored on ${SLUG}`);
    expect(`${refused.message} ${refused.suggestion}`).not.toMatch(/Private example|Likes tea|row 3|line \d/);
    for (const text of await texts()) { expect(text).toContain(unreadable); expect(text).not.toContain('Intro, edited.'); }
  }), 120_000);
});
