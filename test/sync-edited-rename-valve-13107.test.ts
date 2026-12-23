/**
 * #13107: files renamed and edited in one commit keep their pages, and a real mass deletion is still withheld.
 *
 * 1. Protects: the mass-delete valve counts a deleted file only when its page really goes. A file moved and edited at once
 *    (Git pairs it and its identity is confirmed), or respelled at the same slug (`Note.md` to `note.md`), is one page that
 *    moves: same id, new content, no duplicate, however many move together.
 * 2. Fails when: such a sync leaves old copies beside the new pages, drops the edits, replaces the pages (new ids), or when
 *    a deletion escapes the valve because other files moved, new unrelated files arrived, or its new file did not land, or
 *    because it came in a later round of the same sync, or because another kind of sync (`--full` after `--working-tree`) ran
 *    next; or when a withheld deletion keeps the sync from finishing.
 * 3. Existing coverage: test/sync-inexact-rename-6729.test.ts pins which edited renames are confirmed; exact renames and
 *    plain mass deletions have their own suites (sync-pass-completion-6712, sync-reconcile-mass-delete).
 * 4. Real seams: performSync on a managed Git checkout, PGLite and Postgres.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { performSync } from '../src/commands/sync.ts';
import { dryRunConvergence } from '../src/core/persistence/sync-pass.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { prepareRemoteJob, withSubmissionAuthority } from '../src/core/minions/submission-authority.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { withEnv } from './helpers/with-env.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const EDIT = 'One more line.';
const body = (i: number, title = `Note ${i}`) => `---\ntitle: ${title}\ntype: note\n---\n${title} of acme-example. ${'Some text. '.repeat(30)}\n`;
const file = (root: string, name: string) => join(root, 'notes', name);
const sync = (engine: BrainEngine, root: string, extra = {}) => performSync(engine, { sourceId: 'default', repoPath: root, noPull: true, noEmbed: true, concurrency: 1, ...extra } as never) as Promise<{
  status: string; renamed: number; added: number; deleted: number; deletes_withheld?: { count: number } }>;
const pages = async (engine: BrainEngine) => (await engine.executeRaw<{ id: number; slug: string; edited: boolean }>(
  `SELECT id::int AS id, slug, compiled_truth LIKE '%${EDIT}%' AS edited FROM pages WHERE source_id = 'default' AND deleted_at IS NULL AND slug LIKE 'notes/%' ORDER BY slug`));
const ids = async (engine: BrainEngine) => (await pages(engine)).map(p => p.id).sort((a, b) => a - b);
const move = (root: string, from: string, to: string) => {
  const text = readFileSync(file(root, from), 'utf8');
  renameSync(file(root, from), file(root, to)); writeFileSync(file(root, to), `${text}${EDIT}\n`);
};
/** Runs `change` when the sync's second round starts, as another writer would. */
const atRoundTwo = async <T>(change: () => void, run: () => Promise<T>): Promise<T> => {
  let seen = false;
  installFaultHook(async (point, detail) => { if (point === 'sync:round_start' && (detail as { round?: number }).round === 2 && !seen) { seen = true; change(); } });
  try { return await run(); } finally { installFaultHook(undefined); expect(seen).toBe(true); }
};
/** A `sync --full` stopped as its import begins. */
const stopImport = async (engine: BrainEngine, root: string) => {
  const stop = new AbortController();
  await sync(engine, root, { full: true, signal: stop.signal, onProgress: (event: { phase: string }) => { if (event.phase === 'full_import') stop.abort(); } }).catch(() => undefined);
  expect(await engine.executeRaw(`SELECT 1 FROM op_checkpoints WHERE op = 'sync-deletes-withheld'`)).toHaveLength(1);
};
const unrelated = (root: string, i: number) => writeFileSync(file(root, `other-${i}.md`), `---\ntitle: Other ${i}\ntype: note\n---\nSomething else entirely about fund-a, number ${i}.\n`);
const commit = (root: string) => { git(root, 'add', '-A'); git(root, 'commit', '-qm', 'change'); };

for (const backend of testBackends()) describe(`[${backend}] renames with edits and the mass-delete valve (#13107)`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  /** `count` synced notes; `cap` lowers sync.max_deletes so a few deletions trip the valve. */
  const brain = (count: number, run: (b: { engine: BrainEngine; root: string }) => Promise<void>, cap?: number, sourceDir = '.') => managedBrain(async ({ engine, root: checkout }) => {
    const root = join(checkout, sourceDir);
    if (cap !== undefined) await engine.setConfig('sync.max_deletes', String(cap));
    await sync(engine, root);
    await run({ engine, root });
  }, { databaseUrl, sourceDir, setup: ({ root: checkout }) => {
    const root = join(checkout, sourceDir);
    mkdirSync(join(root, 'notes'), { recursive: true });
    for (let i = 0; i < count; i++) writeFileSync(file(root, `Note${i}.md`), body(i));
    durableGitRepo(checkout, ['.']);
  } });

  /** 30 synced notes in a brain without managed writes. */
  const withoutManagedWrites = async (run: (b: { engine: BrainEngine; root: string }) => Promise<void>, stopFirst = false, count = 30) => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-13107-'));
    try {
      await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
        try {
          const root = join(home, 'content');
          mkdirSync(join(root, 'notes'), { recursive: true });
          for (let i = 0; i < count; i++) writeFileSync(file(root, `Note${i}.md`), body(i));
          git(root, 'init', '-q');
          git(root, 'config', 'user.name', 'Example Writer'); git(root, 'config', 'user.email', 'writer@example.invalid');
          commit(root);
          await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [root]);
          if (stopFirst) {
            await stopImport(engine, root);
            expect((await pages(engine)).length).toBe(0);
          }
          await sync(engine, root);
          expect((await pages(engine)).length).toBe(count);
          await run({ engine, root });
        } finally { await close(); }
      });
    } finally { rmSync(home, { recursive: true, force: true }); }
  };

  test('a whole folder renamed and edited in one commit keeps every page', () => brain(25, async ({ engine, root }) => {
    const before = await ids(engine);
    for (let i = 0; i < 25; i++) move(root, `Note${i}.md`, `moved-${i}.md`);
    commit(root);
    expect(await sync(engine, root)).toMatchObject({ status: 'synced', renamed: 25, added: 0, deleted: 0 });
    expect(await ids(engine)).toEqual(before);
    expect((await pages(engine)).every(p => p.edited && p.slug.startsWith('notes/moved-'))).toBe(true);
    expect((await sync(engine, root)).status).toBe('up_to_date');
  }), 240_000);

  test('files respelled and edited keep their pages and take the edits, also with no synced commit to compare', () => brain(6, async ({ engine, root }) => {
    const before = await ids(engine);
    for (let i = 0; i < 6; i++) move(root, `Note${i}.md`, `note${i}.md`);
    commit(root);
    await sync(engine, root);
    expect(await ids(engine)).toEqual(before);
    expect((await pages(engine)).every(p => p.edited)).toBe(true);

    for (let i = 0; i < 6; i++) { renameSync(file(root, `note${i}.md`), file(root, `NOTE${i}.md`)); writeFileSync(file(root, `NOTE${i}.md`), body(i)); }
    commit(root);
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(`UPDATE sources SET last_commit = NULL WHERE id = 'default'`), TEST_WRITE_ATTRIBUTION));
    await sync(engine, root);
    expect(await ids(engine)).toEqual(before);
    expect((await pages(engine)).some(p => p.edited)).toBe(false);
  }, 2), 240_000);

  test('staged edited renames keep their pages in a working-tree sync', () => brain(6, async ({ engine, root }) => {
    const before = await ids(engine);
    for (let i = 0; i < 6; i++) move(root, `Note${i}.md`, `moved-${i}.md`);
    git(root, 'add', '-A');
    await sync(engine, root, { workingTree: true });
    expect(await ids(engine)).toEqual(before);
    expect((await pages(engine)).every(p => p.edited && p.slug.startsWith('notes/moved-'))).toBe(true);
  }, 2), 240_000);

  test('a mass deletion is withheld, alone, beside edited renames and beside unrelated new files', () => brain(12, async ({ engine, root }) => {
    const before = await ids(engine);
    for (let i = 0; i < 4; i++) move(root, `Note${i}.md`, `moved-${i}.md`);
    for (let i = 4; i < 8; i++) rmSync(file(root, `Note${i}.md`));
    commit(root);
    expect(await sync(engine, root)).toMatchObject({ renamed: 4, deleted: 0, deletes_withheld: { count: 4 } });
    expect(await ids(engine)).toEqual(before);

    for (let i = 8; i < 12; i++) { rmSync(file(root, `Note${i}.md`)); unrelated(root, i); }
    commit(root);
    expect(await sync(engine, root)).toMatchObject({ added: 4, deleted: 0, deletes_withheld: { count: 8 } });
    expect(await ids(engine)).toEqual(expect.arrayContaining(before));
  }, 2), 240_000);

  for (const [where, folder] of [['a hidden folder', '../.trash'], ['an excluded folder', '../drafts'], ["a folder outside the source's root", '../../archive']] as const) {
    test.each(['as they are', 'with an edit'])(`notes moved to ${where} %s are withheld, alone and beside edited renames`, how => brain(12, async ({ engine, root }) => {
      await engine.setConfig('sync.exclude', 'drafts/**');
      const before = await ids(engine);
      mkdirSync(join(root, 'notes', folder), { recursive: true });
      const leave = (i: number) => how === 'with an edit' ? move(root, `Note${i}.md`, `${folder}/Note${i}.md`) : renameSync(file(root, `Note${i}.md`), file(root, `${folder}/Note${i}.md`));
      for (let i = 0; i < 4; i++) leave(i);
      commit(root);
      expect(await sync(engine, root)).toMatchObject({ renamed: 0, deleted: 0, deletes_withheld: { count: 4 } });
      expect(await ids(engine)).toEqual(before);

      for (let i = 4; i < 8; i++) leave(i);
      for (let i = 8; i < 12; i++) move(root, `Note${i}.md`, `moved-${i}.md`);
      commit(root);
      expect(await sync(engine, root)).toMatchObject({ renamed: 4, deleted: 0, deletes_withheld: { count: 8 } });
      expect(await ids(engine)).toEqual(before);
    }, 2, 'vault'), 240_000);
  }

  test.each([0, 6])('an edited rename whose new name another page already has still counts as a deletion (%d of 8 at the same slug)', same => brain(8, async ({ engine, root }) => {
    const before = await ids(engine);
    // `same` targets land on a slug a page without a file holds; the others on the fold of one, which is only seen when the batch is built.
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
      for (let i = 0; i < 8; i++) {
        await tx.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter) VALUES ('default', $1, 'note', $2, 'Written by hand.', '', '{}'::jsonb)`,
          [i < same ? `notes/moved-${i}` : `notes/moved--${i}`, `Taken ${i}`]);
      }
    }, TEST_WRITE_ATTRIBUTION));
    for (let i = 0; i < 8; i++) move(root, `Note${i}.md`, `moved-${i}.md`);
    commit(root);
    const result = await sync(engine, root);
    expect(result.deleted).toBe(0);
    expect(result.deletes_withheld?.count).toBe(8);
    expect(await ids(engine)).toEqual(expect.arrayContaining(before));
  }, 2), 240_000);

  test.each(['the same commit', 'a later commit'])('new files in %s do not make missing ones look few', when => brain(30, async ({ engine, root }) => {
    const before = await ids(engine);
    for (let i = 0; i < 20; i++) rmSync(file(root, `Note${i}.md`));
    if (when === 'a later commit') { commit(root); expect(await sync(engine, root)).toMatchObject({ deleted: 0, deletes_withheld: { count: 20 } }); }
    for (let i = 0; i < 20; i++) unrelated(root, i);
    commit(root);
    expect(await sync(engine, root)).toMatchObject({ added: 20, deleted: 0, deletes_withheld: { count: 20 } });
    expect(await ids(engine)).toEqual(expect.arrayContaining(before));

    unrelated(root, 20); commit(root);
    expect(await sync(engine, root)).toMatchObject({ added: 1, deleted: 0, deletes_withheld: { count: 20 } });
    expect((await pages(engine)).length).toBe(51);

    // Most files are back: the few that stay missing are ordinary deletions again.
    for (let i = 0; i < 18; i++) writeFileSync(file(root, `Note${i}.md`), body(i));
    commit(root);
    const last = await sync(engine, root);
    expect(last.deletes_withheld).toBeUndefined();
    expect((await pages(engine)).length).toBe(49);
    expect((await ids(engine)).filter(id => before.includes(id)).length).toBe(28);
  }), 240_000);

  test('a remote caller cannot sync missing files away beside new ones either, also on its second try', () => brain(30, async ({ engine, root }) => {
    const before = await ids(engine);
    const clientId = 'sync-client-example';
    await engine.executeRaw(`INSERT INTO oauth_clients(client_id,client_name,client_secret_hash,scope,source_id,allowed_operations) VALUES($1,'example-client','test-only','admin','default',ARRAY['submit_job'])`, [clientId]);
    const ctx = { engine, remote: true, sourceId: 'default', auth: { clientId, principal: { kind: 'oauth_client', id: clientId }, scopes: ['admin'], sourceId: 'default', allowedOperations: ['submit_job'] } } as unknown as OperationContext;
    for (let i = 0; i < 20; i++) { rmSync(file(root, `Note${i}.md`)); unrelated(root, i); }
    commit(root);
    for (let run = 0; run < 2; run++) {
      const accepted = await prepareRemoteJob(ctx, 'sync', { noPull: true });
      await withSubmissionAuthority(accepted.authority, () => performManagedSync(engine, { ...accepted.data, noEmbed: true, noExtract: true }));
      expect((await pages(engine)).length).toBe(50);
    }
    expect(await sync(engine, root)).toMatchObject({ deleted: 0, deletes_withheld: { count: 20 } });
    expect(await ids(engine)).toEqual(expect.arrayContaining(before));
  }), 240_000);

  test.each([['--full', { full: true }], ['--working-tree', { workingTree: true }]] as const)('without managed writes, new files do not make missing ones look few to sync %s', (_, flags) => withoutManagedWrites(async ({ engine, root }) => {
    await engine.setConfig('sync.exclude', 'drafts/**');
    for (let i = 0; i < 20; i++) { rmSync(file(root, `Note${i}.md`)); unrelated(root, i); }
    if ('full' in flags) commit(root);
    for (let run = 0; run < 3; run++) {
      await sync(engine, root, flags);
      expect((await pages(engine)).length).toBe(50);
    }
    for (let i = 0; i < 18; i++) writeFileSync(file(root, `Note${i}.md`), body(i));
    if ('full' in flags) commit(root);
    await sync(engine, root, flags);
    expect((await pages(engine)).length).toBe(48);
    expect(await engine.executeRaw(`SELECT 1 FROM op_checkpoints WHERE op = 'sync-deletes-withheld'`)).toHaveLength(0);
  }), 240_000);

  test('without managed writes, a first sync that was stopped does not weaken the limit later', () => withoutManagedWrites(async ({ engine, root }) => {
    for (let i = 0; i < 20; i++) { rmSync(file(root, `Note${i}.md`)); unrelated(root, i); }
    commit(root);
    await sync(engine, root, { full: true });
    expect((await pages(engine)).length).toBe(50);
  }, true), 240_000);

  test('without managed writes, a missing page kept in segments counts as deleted and does not stop the sync', () => withoutManagedWrites(async ({ engine, root }) => {
    await engine.executeRaw(`UPDATE pages SET body_storage = 'segmented', body_bytes = octet_length(compiled_truth), compiled_truth = NULL, timeline = NULL WHERE lower(slug) LIKE '%note0'`);
    for (let i = 0; i < 20; i++) move(root, `Note${i}.md`, `moved-${i}.md`);
    commit(root);
    await sync(engine, root, { full: true });
    expect((await pages(engine)).length).toBe(30);
  }), 240_000);

  test.each(['unchanged', 'with an edit', 'unchanged into a folder of another type', 'unchanged with no title of their own'])('without managed writes, sync --full takes files renamed %s for renames, and leaves no copies', how => withoutManagedWrites(async ({ engine, root }) => {
    const untitled = (i: number) => `Only file ${i} says this about acme-example. ${'Some text. '.repeat(30)}\n`;
    if (how.endsWith('of their own')) {
      for (let i = 0; i < 20; i++) writeFileSync(file(root, `Note${i}.md`), untitled(i));
      commit(root); await sync(engine, root);
    }
    if (how.includes('folder')) {
      for (let i = 0; i < 20; i++) writeFileSync(file(root, `Note${i}.md`), untitled(i));
      commit(root); await sync(engine, root);
      mkdirSync(join(root, 'people'));
    }
    for (let i = 0; i < 20; i++) {
      if (how === 'with an edit') move(root, `Note${i}.md`, `moved-${i}.md`);
      else renameSync(file(root, `Note${i}.md`), how.includes('folder') ? join(root, 'people', `Note${i}.md`) : file(root, `moved-${i}.md`));
    }
    commit(root);
    await sync(engine, root, { full: true });
    const live = (await engine.executeRaw<{ slug: string }>(`SELECT slug FROM pages WHERE source_id = 'default' AND deleted_at IS NULL`)).map(p => p.slug);
    expect(live.filter(slug => /^notes\/moved-|^people\//.test(slug)).length).toBe(20);
    expect(live.length).toBe(30);
    expect((await pages(engine)).filter(p => p.edited).length).toBe(how === 'with an edit' ? 20 : 0);
    expect(await engine.executeRaw(`SELECT 1 FROM op_checkpoints WHERE op = 'sync-deletes-withheld'`)).toHaveLength(0);
  }), 240_000);

  test('without managed writes, a file that moved before Git ever had it does not pay for one that is missing', () => withoutManagedWrites(async ({ engine, root }) => {
    await engine.setConfig('sync.max_deletes', '0');
    unrelated(root, 0);
    await sync(engine, root, { full: true });
    renameSync(file(root, 'other-0.md'), file(root, 'other-1.md')); rmSync(file(root, 'Note0.md')); commit(root);
    await sync(engine, root, { full: true });
    expect((await pages(engine)).map(p => p.slug)).toContain('notes/note0');
  }), 240_000);

  test('without managed writes, what sync --working-tree withheld stays withheld for sync --full', () => withoutManagedWrites(async ({ engine, root }) => {
    for (let i = 0; i < 20; i++) { rmSync(file(root, `Note${i}.md`)); unrelated(root, i); }
    for (const flags of [{ workingTree: true }, { full: true }, { workingTree: true }, { full: true, exclude: ['notes/Note*'] }, { full: true }]) {
      await sync(engine, root, flags);
      expect((await pages(engine)).length).toBe(50);
    }
    git(root, 'checkout', '-q', '--', '.');
    await sync(engine, root, { full: true });
    expect((await pages(engine)).length).toBe(50);
    expect(await engine.executeRaw(`SELECT 1 FROM op_checkpoints WHERE op = 'sync-deletes-withheld'`)).toHaveLength(0);
  }), 240_000);

  test.each(['and nothing else in common', 'also as its heading', 'and most of its text, but another id'])('without managed writes, an unrelated new file with the title of a missing one %s does not release the rest', how => withoutManagedWrites(async ({ engine, root }) => {
    const heading = how.includes('heading') ? '# Note 0\n\n' : '', copied = how.includes('another id');
    const text = (id: string, line: string) => `---\n${copied ? `id: ${id}\n` : ''}title: Note 0\ntype: note\n---\n${heading}${line}\n`;
    const line = `Only this note says this about acme-example. ${'Some text. '.repeat(30)}`;
    writeFileSync(file(root, 'Note0.md'), text('note-a', line)); commit(root); await sync(engine, root);
    for (let i = 0; i < 16; i++) rmSync(file(root, `Note${i}.md`));
    commit(root); await sync(engine, root, { full: true });
    writeFileSync(file(root, 'other-0.md'), text('note-b', copied ? `${line}\n\n${EDIT}` : 'Something else entirely about fund-a.')); unrelated(root, 1);
    commit(root); await sync(engine, root, { full: true });
    expect((await pages(engine)).length).toBe(32);
  }), 240_000);

  test('without managed writes, files that come back do not make missing ones look few', () => withoutManagedWrites(async ({ engine, root }) => {
    for (let i = 0; i < 20; i++) rmSync(file(root, `Note${i}.md`));
    commit(root); await sync(engine, root);
    expect((await pages(engine)).length).toBe(30);
    for (let i = 0; i < 20; i++) { writeFileSync(file(root, `Note${i}.md`), body(i)); rmSync(file(root, `Note${i + 20}.md`)); }
    commit(root);
    for (let run = 0; run < 2; run++) {
      await sync(engine, root, { full: true });
      expect((await pages(engine)).length).toBe(50);
    }
  }, false, 50), 240_000);

  test('without managed writes, a sync --full that was stopped long ago does not hold ordinary deletions back', () => withoutManagedWrites(async ({ engine, root }) => {
    await stopImport(engine, root);
    for (let i = 0; i < 100; i++) unrelated(root, i);
    commit(root); await sync(engine, root);
    for (let i = 0; i < 16; i++) rmSync(file(root, `Note${i}.md`));
    commit(root); await sync(engine, root, { full: true });
    expect((await pages(engine)).length).toBe(114);
  }), 240_000);

  test('without managed writes, what sync --working-tree withheld on a small source stays withheld on every try', () => withoutManagedWrites(async ({ engine, root }) => {
    for (let i = 0; i < 12; i++) { rmSync(file(root, `Note${i}.md`)); unrelated(root, i); }
    for (const flags of [{ workingTree: true }, { workingTree: true }, { full: true }, { full: true }]) {
      await sync(engine, root, flags);
      expect((await pages(engine)).length).toBe(32);
    }
  }, false, 20), 240_000);

  test('a missing file that comes back under a taken name does not release the ones that were withheld', () => brain(30, async ({ engine, root }) => {
    const before = await ids(engine), text = readFileSync(file(root, 'Note0.md'), 'utf8');
    for (let i = 0; i < 16; i++) { rmSync(file(root, `Note${i}.md`)); unrelated(root, i); }
    commit(root);
    expect(await sync(engine, root)).toMatchObject({ deleted: 0, deletes_withheld: { count: 16 } });
    expect(await dryRunConvergence(engine, { sourceId: 'default', full: false, redactPaths: false, noEmbed: true, noExtract: true, noSchemaPack: true })).toMatchObject({ deletes: { count: 16, reconcilable: 30, ratio: 0.533, verdict: 'withheld' }, deletes_withheld: { count: 16, ratio: 0.533 } });
    writeFileSync(file(root, 'other--0.md'), text); commit(root);
    expect(await sync(engine, root)).toMatchObject({ deleted: 0, deletes_withheld: { count: 16 } });
    expect(await ids(engine)).toEqual(expect.arrayContaining(before));
  }), 240_000);

  test('a sync of only some files does not forget what was withheld', () => brain(30, async ({ engine, root }) => {
    for (let i = 0; i < 20; i++) { rmSync(file(root, `Note${i}.md`)); unrelated(root, i); }
    commit(root);
    expect(await sync(engine, root)).toMatchObject({ deleted: 0, deletes_withheld: { count: 20 } });
    for (const [i, flags] of [{ exclude: ['notes/Note*'] }, { strategy: 'code' }, { exclude: ['notes/other*'] }].entries()) {
      await sync(engine, root, flags);
      unrelated(root, 20 + i); commit(root);
      expect(await sync(engine, root)).toMatchObject({ deleted: 0, deletes_withheld: { count: 20 } });
    }
  }), 240_000);

  test('new files that go again while the sync runs are not measured against the pages from before', () => brain(30, async ({ engine, root }) => {
    for (let i = 0; i < 100; i++) unrelated(root, i);
    commit(root);
    const result = await atRoundTwo(() => { for (let i = 0; i < 16; i++) rmSync(file(root, `other-${i}.md`)); commit(root); }, () => sync(engine, root));
    expect(result.deletes_withheld).toBeUndefined();
    await sync(engine, root);
    expect((await pages(engine)).length).toBe(114);
  }), 240_000);

  test('the caps hold for the whole sync, not for each of its rounds', () => brain(8, async ({ engine, root }) => {
    for (let i = 0; i < 2; i++) rmSync(file(root, `Note${i}.md`));
    commit(root);
    const result = await atRoundTwo(() => { for (let i = 2; i < 4; i++) rmSync(file(root, `Note${i}.md`)); commit(root); }, () => sync(engine, root));
    expect(result).toMatchObject({ deleted: 2, deletes_withheld: { count: 2 } });
    expect((await pages(engine)).length).toBe(6);
  }, 2), 240_000);

  test('a page moved onto a slug another file already has is withheld with the rest, and the sync finishes', () => brain(6, async ({ engine, root }) => {
    for (let i = 0; i < 4; i++) writeFileSync(file(root, `taken-${i}.md`), body(i, `Taken ${i}`));
    commit(root);
    await sync(engine, root);
    const before = await ids(engine);
    // Same bytes, and a new name that folds onto the slug of `taken-<i>.md`.
    for (let i = 0; i < 4; i++) renameSync(file(root, `Note${i}.md`), file(root, `taken--${i}.md`));
    commit(root);
    const result = await sync(engine, root);
    expect(result).toMatchObject({ deleted: 0, deletes_withheld: { count: 4 } });
    expect(result.status).not.toBe('partial');
    expect(await ids(engine)).toEqual(before);
    expect((await sync(engine, root)).status).not.toBe('partial');
    expect(await ids(engine)).toEqual(before);
  }, 2), 240_000);

  test('new names staged while the sync runs still keep their pages', () => brain(6, async ({ engine, root }) => {
    const before = await ids(engine);
    const texts = [0, 1, 2, 3].map(i => readFileSync(file(root, `Note${i}.md`), 'utf8'));
    for (let i = 0; i < 4; i++) rmSync(file(root, `Note${i}.md`));
    unrelated(root, 0);
    git(root, 'add', '-A');
    await atRoundTwo(() => { texts.forEach((text, i) => writeFileSync(file(root, `moved-${i}.md`), `${text}${EDIT}\n`)); git(root, 'add', '-A'); }, () => sync(engine, root, { workingTree: true }));
    expect((await pages(engine)).filter(p => p.edited).map(p => p.id).sort((a, b) => a - b)).toEqual(before.slice(0, 4));
    expect((await pages(engine)).length).toBe(7);
  }, 2), 240_000);
});
