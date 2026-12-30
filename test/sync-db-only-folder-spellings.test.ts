/**
 * A storage.db_only folder protects its pages however gbrain.yml spells it.
 *
 * 1. Protects: gbrain.yml names folders and sync decides by page slug, so a folder whose slug differs from its name (a
 *    space, `&`, an accent, capitals) or that is written with `./` or `/` in front still keeps its pages when their files
 *    leave Git.
 * 2. Fails when: a managed sync deletes such pages, or keeps a page of a neighbouring folder that is not declared.
 * 3. Existing coverage: test/sync-storage-invalid-8007.test.ts (a declaration that cannot be read) and
 *    test/storage-config.test.ts (parsing) use lower-case names without spaces.
 * 4. Real seams: performManagedSync on a managed Git checkout, PGLite and Postgres.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { getStorageTier, storageConfigFromYaml } from '../src/core/storage-config.ts';
import { manageGitignoreAtGitRoot, warnAboutStorageFolders } from '../src/commands/sync/gitignore.ts';
import { createSyncBaselineCommit } from '../src/core/sync-git.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const OPTS = { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true };
/** The folder on disk, how gbrain.yml writes it, and its pages' slug prefix. */
const SPELLINGS = [
  ['library', 'library/', 'library'],
  ['Meeting Notes', 'Meeting Notes/', 'meeting-notes'],
  ['R&D', 'R&D/', 'rd'],
  ['Café', 'Café', 'cafe'],
  ['Team/Old Files', 'Team/Old Files/', 'team/old-files'],
  ['cards', './cards/', 'cards'],
  ['papers', '/papers/', 'papers'],
  ['My Clips', './My Clips', 'my-clips'],
  ['Plans #2', 'Plans #2/', 'plans-2'],
] as const;
const yml = (key = 'db_only') => `storage:\n  ${key}:\n${SPELLINGS.map(([, declared]) => `    - "${declared}"\n`).join('')}`;
const note = (title: string) => `---\ntype: concept\ntitle: ${title}\n---\n\nThe body of ${title}.\n`;

for (const backend of testBackends()) describe(`[${backend}] a db_only folder is protected however gbrain.yml spells it`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  test.each([false, true])('its pages stay when their files leave Git; a page beside it is deleted (full: %p)', full => managedBrain(async ({ engine, root }) => {
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    writeFileSync(join(root, 'gbrain.yml'), yml());
    writeFileSync(join(root, '.gitignore'), SPELLINGS.map(([dir]) => `/${dir}/\n`).join(''));
    git(root, 'rm', '-r', '-q', '--cached', ...SPELLINGS.map(([dir]) => dir));
    for (const [dir] of SPELLINGS) rmSync(join(root, dir, 'gone.md'));
    git(root, 'rm', '-q', 'meeting/gone.md');
    git(root, 'add', '-A'); git(root, 'commit', '-qm', 'untrack');
    expect(await performManagedSync(engine, { ...OPTS, full })).toMatchObject({ status: 'synced', deleted: 1 });
    const live = (await engine.executeRaw<{ slug: string }>(`SELECT slug FROM pages WHERE source_id = 'default' AND deleted_at IS NULL`)).map(row => row.slug).sort();
    expect(live).toEqual([...SPELLINGS.flatMap(([, , slug]) => [`${slug}/card`, `${slug}/gone`]), 'meeting/keep'].sort());
  }, { databaseUrl, setup: ({ root }) => {
    for (const [dir] of SPELLINGS) {
      mkdirSync(join(root, dir), { recursive: true });
      for (const name of ['card', 'gone']) writeFileSync(join(root, dir, `${name}.md`), note(`${dir} ${name}`));
    }
    mkdirSync(join(root, 'meeting'));
    for (const name of ['keep', 'gone']) writeFileSync(join(root, 'meeting', `${name}.md`), note(`meeting ${name}`));
    durableGitRepo(root, ['.']);
  } }), 240_000);
});

/** What `run` says on stderr about storage folders. */
const reports = (run: () => void): string[] => {
  const seen: string[] = [], original = console.error;
  console.error = (...args: unknown[]) => { seen.push(args.join(' ')); };
  try { run(); } finally { console.error = original; }
  return seen.filter(line => line.includes('storage.db_only'));
};

describe('the other readers of a storage folder', () => {
  test.each(['db_only', 'db_tracked'] as const)('storage tiers match every spelling of a %s folder and nothing beside it', key => {
    const config = storageConfigFromYaml(yml(key), 'gbrain.yml')!;
    for (const [, , slug] of SPELLINGS) {
      expect(getStorageTier(`${slug}/card`, config)).toBe(key);
      expect(getStorageTier(`${slug}-more/card`, config)).toBe('unspecified');
    }
    expect(getStorageTier('card', config)).toBe('unspecified');
    // A name slugs leave out would stand for the whole folder around it.
    const nameless = storageConfigFromYaml(`storage:\n  ${key}:\n    - notes/★/\n    - ★/\n`, 'gbrain.yml')!;
    for (const slug of ['notes/card', 'card']) expect(getStorageTier(slug, nameless)).toBe('unspecified');
  });

  test('gbrain.yml keeps a quoted name whole, in a list or on one line, and drops the comment after it', () => {
    const names = ['Plans #2/', 'Clients [old]/', 'notes/'];
    expect(storageConfigFromYaml(`storage:\n  db_only: # kept out of Git\n    - "Plans #2/" # the second\n    - 'Clients [old]/'\n    - notes/ # Bob's\n`, 'gbrain.yml')!.db_only).toEqual(names);
    expect(storageConfigFromYaml(`storage:\n  db_only: ["Plans #2/", 'Clients [old]/', notes/] # all three\n`, 'gbrain.yml')!.db_only).toEqual(names);
    const quoted = ["Team's Notes/", 'The "Old" Files/', "Bob's #1, new/"];
    expect(storageConfigFromYaml(`storage:\n  db_only:\n    - 'Team''s Notes/' # his\n    - "The \\"Old\\" Files/"\n    - 'Bob''s #1, new/'\n`, 'gbrain.yml')!.db_only).toEqual(quoted);
    expect(storageConfigFromYaml(`storage:\n  db_only: ['Team''s Notes/', "The \\"Old\\" Files/", 'Bob''s #1, new/']\n`, 'gbrain.yml')!.db_only).toEqual(quoted);
  });

  test.each([['./library/', 'library/'], ['meeting-notes/', 'Meeting Notes/'], ['Café/', 'cafe/'], ['R&D/', 'rd/']])('one folder in both tiers is refused in any spelling: %s and %s', (tracked, dbOnly) => {
    expect(() => storageConfigFromYaml(`storage:\n  db_tracked:\n    - ${tracked}\n  db_only:\n    - ${dbOnly}\n`, 'gbrain.yml')).toThrow('appears in both');
  });

  test('a source in a folder of its repository is reported by its own gbrain.yml', () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-db-only-')), source = join(root, 'brain');
    try {
      git(root, 'init', '-q');
      mkdirSync(join(source, 'library'), { recursive: true });
      writeFileSync(join(source, 'library', 'card.md'), note('card'));
      writeFileSync(join(source, 'gbrain.yml'), 'storage:\n  db_only:\n    - library/\n');
      git(root, 'add', '-A');
      const [open, tracked] = reports(() => warnAboutStorageFolders(source));
      expect(open).toContain('Git does not ignore library/,');
      expect(tracked).toContain('1 file(s) in storage.db_only folders are in Git, for example library/card.md');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('a folder spelled with // or /./ is the folder, and a name slugs leave out never covers the folder around it', () => {
    const config = storageConfigFromYaml(`storage:\n  db_only:\n    - notes//x/\n    - ./clips/./old/\n    - 'plans\\★\\'\n`, 'gbrain.yml')!;
    expect(config.db_only.slice(0, 2)).toEqual(['notes/x/', 'clips/old/']);
    for (const [slug, tier] of [['notes/x/card', 'db_only'], ['clips/old/card', 'db_only'], ['plans/card', 'unspecified']] as const) expect(getStorageTier(slug, config)).toBe(tier);
  });

  test('sync keeps every folder on disk that holds the pages of a db_only folder out of Git, and tells what a rule of yours lets through', () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-db-only-'));
    const at = (path: string) => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), note(path)); };
    try {
      git(root, 'init', '-q');
      writeFileSync(join(root, 'gbrain.yml'), `storage:\n  db_only:\n    - Meeting Notes/\n    - library/\n    - linked/\n    - 'C*/'\n    - '#inbox/x/'\n`);
      writeFileSync(join(root, '.gitignore'), '#inbox/x/\n');
      for (const path of ['Meeting Notes/card.md', 'meeting-notes/new.md', 'Library/card.md', 'elsewhere/card.md', 'Code/card.md', '#inbox/x/card.md']) at(path);
      symlinkSync('elsewhere', join(root, 'linked'));
      expect(reports(() => manageGitignoreAtGitRoot(root))).toEqual([]);
      git(root, 'add', '-A');
      expect(git(root, 'ls-files').trim().split('\n').sort()).toEqual(['.gitignore', 'Code/card.md', 'elsewhere/card.md', 'gbrain.yml', 'linked']);
      // A rule that lets only Markdown back in is told too, and so are the tracked files.
      const rules = `${readFileSync(join(root, '.gitignore'), 'utf8').replace('/Library/\n', '')}/Library/*\n!/Library/*.md\n`;
      writeFileSync(join(root, '.gitignore'), rules);
      git(root, 'add', '-A');
      const [open, tracked] = reports(() => manageGitignoreAtGitRoot(root));
      expect(open).toContain('Git does not ignore Library/ (library/ in gbrain.yml),');
      expect(tracked).toContain('for example Library/card.md');
      expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe(rules);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('the first commit gbrain makes leaves out both names of a folder', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-db-only-'));
    try {
      git(root, 'init', '-q');
      writeFileSync(join(root, 'gbrain.yml'), "storage:\n  db_only:\n    - 'Meeting Notes/'\n");
      for (const dir of ['Meeting Notes', 'meeting-notes', 'Plans']) { mkdirSync(join(root, dir)); writeFileSync(join(root, dir, 'card.md'), note(dir)); }
      createSyncBaselineCommit(root);
      expect(git(root, 'ls-files').trim().split('\n').sort()).toEqual(['Plans/card.md', 'gbrain.yml']);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('the first commit gbrain makes leaves out every folder that holds the pages of a db_only folder', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-db-only-'));
    try {
      git(root, 'init', '-q');
      writeFileSync(join(root, 'gbrain.yml'), "storage:\n  db_only:\n    - media/\n    - drafts/**\n");
      for (const dir of ['Media', 'drafts', 'Plans']) { mkdirSync(join(root, dir)); writeFileSync(join(root, dir, 'card.md'), note(dir)); }
      createSyncBaselineCommit(root);
      expect(git(root, 'ls-files').trim().split('\n').sort()).toEqual(['Plans/card.md', 'gbrain.yml']);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('the .gitignore line keeps every spelled folder out of Git', () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-db-only-'));
    try {
      git(root, 'init', '-q');
      // Sync makes no pages from a name with brackets.
      writeFileSync(join(root, 'gbrain.yml'), `${yml()}    - 'Clients [old]/'\n`);
      for (const [dir] of [...SPELLINGS, ['Clients [old]']]) { mkdirSync(join(root, dir), { recursive: true }); writeFileSync(join(root, dir, 'card.md'), note(dir)); }
      mkdirSync(join(root, 'Plans')); writeFileSync(join(root, 'Plans', 'card.md'), note('Plans'));
      expect(reports(() => manageGitignoreAtGitRoot(root))).toEqual([]);
      git(root, 'add', '-A');
      expect(git(root, 'ls-files').trim().split('\n').sort()).toEqual(['.gitignore', 'Plans/card.md', 'gbrain.yml']);
      const written = readFileSync(join(root, '.gitignore'), 'utf8');
      expect(reports(() => manageGitignoreAtGitRoot(root))).toEqual([]);
      expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe(written);

      // Another rule can undo a line, and a file can be in Git already: sync says so and changes nothing.
      writeFileSync(join(root, '.gitignore'), `${written}!/library/\n`);
      git(root, 'add', '-f', 'papers/card.md');
      const [open, tracked] = reports(() => manageGitignoreAtGitRoot(root));
      expect(open).toContain('Git does not ignore library/,');
      expect(tracked).toContain('1 file(s) in storage.db_only folders are in Git, for example papers/card.md');
      expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe(`${written}!/library/\n`);
      expect(git(root, 'ls-files', 'papers').trim()).toBe('papers/card.md');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
