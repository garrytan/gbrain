/**
 * #13398: importing a file that already is its page's canonical file reads it and does not re-render it. `gbrain sync` of a
 * plain folder (no Git, so no history to get the text back from), `gbrain import` of a file or folder inside its source root
 * and the queued `import` job all take this path (persistence/import-prepare.ts, kept-import-file.ts).
 * Fails when: an import changes a byte the page did not add (a YAML comment, key order, `02134`, `1.10`, a date, a byte
 * order mark, line endings, indentation, trailing spaces, a `## Timeline` heading), replaces a file it changes nothing in,
 * drops what only the database holds, re-renders a note it cannot add that to, or hands gbrain's own commit a secret that
 * only the raw file shows; or when `gbrain repair import-originals` misses an earlier text, alters its bytes or writes anywhere
 * but the new folder. PGLite always; Postgres too when DATABASE_URL is set.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runImport } from '../src/commands/import.ts';
import { parseRepairArgs } from '../src/commands/repair.ts';
import { runRepairImportOriginals } from '../src/commands/repair-import-originals.ts';
import { performSync } from '../src/commands/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { makeImportHandler } from '../src/core/minions/handlers/import.ts';
import { operations } from '../src/core/operations.ts';
import { runManagedSourceLifecycle } from '../src/core/persistence/source-lifecycle.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { managedBrain, settleManagedGitEffects, type ManagedBrain } from './helpers/managed-brain.ts';

const backends = [undefined, ...(process.env.DATABASE_URL ? [process.env.DATABASE_URL] : [])];
const S = 'notes-example';
const FACTS = '<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n| 1 | Likes tea | preference | 1.0 | world | medium | 2026-01-01 |  | chat |  |\n<!--- gbrain:facts:end -->';
const ALICE = '---\n# reviewed by hand\ntitle: Alice Example\ntype: person\nzip: 02134\nversion: 1.10\nborn: 1990-04-02\ntags: [team, advisor] # two\n---\n\n# Alice Example\n\nWorks at acme-example.\n';
const NOTES: Record<string, string> = {
  'people/alice-example.md': ALICE,
  'notes/plain.md': '# Garden plan\n\nPlant the beans in May.\n',
  'notes/windows.md': '---\r\ntitle: Windows note\r\ntype: note\r\n---\r\n\r\nFirst line.\r\n\r\nSecond line.  \r\n',
  'notes/bom.md': '\uFEFF---\ntitle: Marked\ntype: note\n---\n\nText.\n',
  'notes/timeline.md': '---\ntitle: Dated\ntype: note\n---\n\nBody text.\n\n## Timeline\n\n- **2026-01-02** | Met alice-example\n',
  'notes/spaces.md': '---\ntitle: Spaces\ntype: note\n---\n\n\n\n    indented code first\n\nEnd without newline   ',
  'notes/facts.md': `---\ntitle: Facts\ntype: note\n---\n\n## Facts\n\n${FACTS}\n\nAfter.\n`,
};

interface Vault extends ManagedBrain { dir: string; write(path: string, text: string): string; read(path: string): string; sync(): ReturnType<typeof performSync> }
/** A managed brain and a folder of notes registered as a source the way `gbrain sources add --path` does; `git` commits the folder first. */
const vault = (url: string | undefined, files: Record<string, string>, run: (v: Vault) => Promise<void>, git = false) => managedBrain(async brain => {
  const dir = join(brain.root, '..', 'vault');
  mkdirSync(dir);
  const write = (path: string, text: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); return join(dir, path); };
  for (const [path, text] of Object.entries(files)) write(path, text);
  if (git) { inGit(dir, 'init', '-q'); inGit(dir, 'add', '.'); inGit(dir, 'commit', '-qm', 'notes'); }
  expect(await runManagedSourceLifecycle(brain.engine, { operation: 'add', sourceId: S, path: dir })).toMatchObject({ state: 'committed' });
  await run({ ...brain, dir, write, read: path => readFileSync(join(dir, path), 'utf8'), sync: () => performSync(brain.engine, { sourceId: S, noPull: true, noEmbed: true }) });
}, { databaseUrl: url });
const inGit = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=Example', '-c', 'user.email=example@example.com', ...args], { encoding: 'utf8' });
const importFile = async (engine: BrainEngine, path: string) => expect(await runImport(engine, [path, '--no-embed'], { sourceId: S })).toMatchObject({ errors: 0 });
const page = (engine: BrainEngine, slug: string) => engine.getPage(slug, { sourceId: S });
/** A tag the database holds and the file does not, as a write with `sync.write_through` off leaves it. */
const databaseTag = (engine: BrainEngine, slug: string, tag: string) => engine.transaction(tx => withCoordinatedWrite(tx, [S], () => tx.addTag(slug, tag, { sourceId: S }), TEST_WRITE_ATTRIBUTION));

describe.each(backends.map(url => [url ? 'postgres' : 'pglite', url] as const))('an import leaves its own file as it was written (%s)', (_name, url) => {
  const ways: Array<[string, (v: Vault) => Promise<unknown>]> = [
    ['gbrain sync of a plain folder', async v => expect(await v.sync()).toMatchObject({ status: 'synced', added: Object.keys(NOTES).length })],
    ['gbrain import of single files', async v => { for (const path of Object.keys(NOTES)) await importFile(v.engine, join(v.dir, path)); }],
    ['the queued import job', v => makeImportHandler(v.engine)({ data: { dir: v.dir, sourceId: S, noEmbed: true } } as never)],
  ];
  for (const [name, run] of ways) test(`${name} changes no byte and replaces no file`, () => vault(url, NOTES, async v => {
    const state = () => Object.fromEntries(Object.keys(NOTES).map(path => { const { ino, mtimeMs } = statSync(join(v.dir, path)); return [path, { text: v.read(path), ino, mtimeMs }]; }));
    const before = state();
    await run(v);
    expect(state()).toEqual(before);
    expect((await page(v.engine, 'people/alice-example'))?.compiled_truth).toContain('Works at acme-example.');
    expect((await page(v.engine, 'notes/plain'))?.title).toBe('Garden plan');
    expect((await page(v.engine, 'notes/timeline'))?.timeline).toContain('Met alice-example');
    expect(await v.sync()).toMatchObject({ status: 'synced', added: 0 });
    expect(state()).toEqual(before);
  }), 180_000);

  test('an edit is kept as written, also one only in a comment', () => vault(url, { 'people/alice-example.md': ALICE }, async v => {
    await v.sync();
    const moved = ALICE.replace('acme-example.', 'widget-co.');
    v.write('people/alice-example.md', moved);
    expect(await v.sync()).toMatchObject({ status: 'synced', added: 1 });
    expect((await page(v.engine, 'people/alice-example'))?.compiled_truth).toContain('Works at widget-co.');
    expect(v.read('people/alice-example.md')).toBe(moved);
    const commented = moved.replace('# reviewed by hand', '# reviewed by hand\n# second look in spring');
    v.write('people/alice-example.md', commented);
    expect((await v.sync()).status).toBe('synced');
    expect(v.read('people/alice-example.md')).toBe(commented);
  }), 180_000);

  const list = '---\ntags:\n  - team # first\n  - advisor\nzip: 02134\n---\n\nText.\n', crlf = '---\r\ntitle: W\r\nzip: 02134\r\n---\r\n\r\nText.  \r\n', bare = 'Just text,  no title.  \n\n\n';
  const tagged: Array<[string, string, string]> = [
    ['a one-line list', ALICE, ALICE.replace('[team, advisor]', '[team, advisor, database-only]')],
    ['a block list', list, list.replace('  - advisor\n', '  - advisor\n  - database-only\n')],
    ['no tags key, Windows line endings', crlf, crlf.replace('02134\r\n', '02134\r\ntags: [database-only]\r\n')],
    ['no frontmatter (what the import read is written above the text)', bare, `---\ntitle: N3\ntype: note\ntags: [database-only]\n---\n\n${bare}`],
  ];
  test('a tag only the database holds is the one thing added', () => vault(url, Object.fromEntries(tagged.map(([, text], i) => [`misc/n${i}.md`, text])), async v => {
    await v.sync();
    for (const [i, [name, text, expected]] of tagged.entries()) {
      await databaseTag(v.engine, `misc/n${i}`, 'database-only');
      const file = v.write(`misc/n${i}.md`, text.replace(/(Text|Works|Just)/, 'Now $1'));
      await importFile(v.engine, file);
      expect([name, v.read(`misc/n${i}.md`)]).toEqual([name, expected.replace(/(Text|Works|Just)/, 'Now $1')]);
      expect(await v.engine.getTags(`misc/n${i}`, { sourceId: S })).toContain('database-only');
    }
  }), 180_000);

  test('a note that cannot take the tag without a rewrite is imported and left as it is', () => vault(url, { 'misc/odd.md': '---\ntags: &t [team]\nzip: 02134\n---\n\nText.\n' }, async v => {
    await v.sync();
    await databaseTag(v.engine, 'misc/odd', 'database-only');
    const edited = v.read('misc/odd.md').replace('Text.', 'New text.');
    await importFile(v.engine, v.write('misc/odd.md', edited));
    expect(v.read('misc/odd.md')).toBe(edited);
    expect((await page(v.engine, 'misc/odd'))?.compiled_truth).toBe('New text.');
  }), 180_000);

  test('a repaired facts table changes only the cell that was wrong', () => vault(url, {}, async v => {
    const note = (confidence: string) => `---\r\n# keep\r\nzip: 02134\r\n---\r\n\r\n  Intro.  \r\n\r\n${FACTS.replace('| 1.0 |', `| ${confidence} |`)}\n\r\nAfter.  \r\n\r\n\r\n`;
    await importFile(v.engine, v.write('notes/percent.md', note('90%')));
    expect(v.read('notes/percent.md')).toBe(note('0.9'));
    expect(await v.sync()).toMatchObject({ status: 'synced', added: 0 });
  }), 180_000);

  test('an agent can still write to a page whose file was kept', () => vault(url, { 'notes/plain.md': NOTES['notes/plain.md']!, 'notes/windows.md': NOTES['notes/windows.md']!, 'people/alice-example.md': ALICE }, async v => {
    await v.sync();
    for (const slug of ['notes/plain', 'notes/windows', 'people/alice-example']) {
      await operations.find(op => op.name === 'add_timeline_entry')!.handler({ ...v.ctx, sourceId: S }, { slug, date: '2026-05-04', summary: 'Checked with the owner' });
      expect(v.read(`${slug}.md`)).toContain('Checked with the owner');
    }
  }), 180_000);

  test('in a Git checkout the file is committed as written, unless only its raw text holds a secret', () => vault(url, { 'seed.md': 'Seed.\n' }, async v => {
    const note = (comment: string) => `---\n# ${comment}\nzip: 02134\n---\n\nText.\n`;
    await v.engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled'");
    const secret = note(`key ${'AKIA' + 'Z7QX4N2MPLR9TKWB'}`);
    await importFile(v.engine, v.write('a.md', note('by hand')));
    await importFile(v.engine, v.write('b.md', secret));
    await settleManagedGitEffects(v.engine, S);
    expect([v.read('a.md'), v.read('b.md')]).toEqual([note('by hand'), secret]);
    expect(await page(v.engine, 'b')).toBeTruthy();
    expect(inGit(v.dir, 'status', '--porcelain', '-uall').split('\n').filter(Boolean)).toEqual(['?? b.md']);
    expect(inGit(v.dir, 'show', 'HEAD:a.md')).toBe(note('by hand'));
  }, true), 180_000);

  test('gbrain repair import-originals gives back the bytes a re-rendering import replaced, and a sync keeps them', () => vault(url, NOTES, async v => {
    await v.sync();
    const lost = ['people/alice-example.md', 'notes/plain.md', 'notes/bom.md', 'notes/windows.md', 'notes/spaces.md'].sort();
    for (const path of lost) v.write(path, `---\ntitle: Rewritten\ntype: note\n${path.startsWith('people') ? 'tags: [advisor, team]\n' : ''}---\n\nRewritten ${path}\n`);
    await v.sync();
    const rewritten = lost.map(path => v.read(path)), out = join(v.root, '..', 'recovered');
    const listed = await runRepairImportOriginals(v.engine, { source: S });
    expect(listed).toMatchObject({ out: null, originals: lost.map(path => ({ path, note: 'differs' })) });
    expect(existsSync(out)).toBe(false);
    const { originals } = await runRepairImportOriginals(v.engine, { source: S, out });
    expect(originals.map(({ path, exact }) => ({ path, exact }))).toEqual(lost.map(path => ({ path, exact: true })));
    expect(lost.map(path => v.read(path))).toEqual(rewritten);
    for (const { path, written } of originals) {
      expect(readFileSync(written!, 'utf8')).toBe(NOTES[path]!);
      expect(statSync(written!).mode & 0o777).toBe(0o600);
      v.write(path, readFileSync(written!, 'utf8'));
    }
    await v.sync();
    for (const path of lost) expect(v.read(path)).toBe(NOTES[path]!);
    await expect(runRepairImportOriginals(v.engine, { source: S, out })).rejects.toThrow('already exists');
    await expect(runRepairImportOriginals(v.engine, { source: S, out: join(v.dir, 'recovered') })).rejects.toThrow('inside the source folder');
    expect(existsSync(join(v.dir, 'recovered'))).toBe(false);
  }), 180_000);
});

test('gbrain repair import-originals takes a source and never --apply', () => {
  expect(parseRepairArgs(['import-originals', '--source', S, '--out', '/tmp/new'])).toMatchObject({ kind: 'import-originals', source: S, out: '/tmp/new' });
  expect(() => parseRepairArgs(['import-originals'])).toThrow('--source');
  expect(() => parseRepairArgs(['import-originals', '--source', S, '--apply'])).toThrow('--apply');
});
