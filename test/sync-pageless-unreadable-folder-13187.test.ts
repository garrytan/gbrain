/**
 * #13187: a folder gbrain may not open and does not need (`lost+found` at the root of a volume, an ignored database
 * folder) must not stop sync, link extraction or `gbrain dream`. A folder that may hold a page
 * still stops them (#12104, #12922): one that is not ignored, one with a committed or staged-for-removal file, and one
 * that live pages came from.
 *
 * Seam: `_setVolumeRootProbeForTests` names the volume root, since a test cannot mount a disk. `chmod 000` stands for a
 * folder of another account, so the file skips as root and on Windows. Synthetic fixtures only.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { findBacklinkGaps } from '../src/commands/backlinks.ts';
import { runExtractCore } from '../src/commands/extract.ts';
import { collectSyncableFiles } from '../src/commands/import.ts';
import { performSync } from '../src/commands/sync.ts';
import { runCycle, runPhaseBacklinks } from '../src/core/cycle.ts';
import { extractTakesFromFs } from '../src/core/cycle/extract-takes.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { makeBacklinksHandler } from '../src/core/minions/handlers/backlinks.ts';
import { _setVolumeRootProbeForTests, entriesThatMayHoldPages, isVolumeSystemFolder, pagelessReason, slugMayComeFrom } from '../src/core/pageless-folder.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { discoverManagedSync } from '../src/core/persistence/sync-discovery.ts';
import { assertNoPhysicalRootOverlap } from '../src/core/persistence/physical-root-record.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { pathToSlug } from '../src/core/sync.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const testChmod = process.platform !== 'win32' && (process.getuid?.() ?? 1) !== 0 ? test : test.skip;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const page = (title: string, body: string) => `---\ntitle: ${title}\ntype: person\n---\n\n${body}\n`;

test('#13187 every slug a file can get inside a folder may come from that folder', () => {
  const names = ['data', 'Data Dump', ' data', 'data-', '-', '📌', '🗂️ entities', 'équipe', '数据库', 'v1.0', '.cache', '_raw', 'x', 'x-ts', "it's", '...'];
  const kinds = [['markdown', '.md'], ['markdown', '.mdx'], ['code', '.ts'], ['code', '.d.ts']] as const;
  const folders = names.flatMap(name => [name, ...names.map(inner => `${name}/${inner}`)]);
  const files = folders.flatMap(folder => names.flatMap(name => [`${name}`, `${name}/note`]).flatMap(name => kinds.map(([pageKind, ending]) => ({ folder, pageKind, path: `${folder}/${name}${ending}` }))));
  expect(files.filter(({ folder, pageKind, path }) => !slugMayComeFrom(folder, pathToSlug(path, undefined, { pageKind }), pageKind === 'code')).map(file => file.path)).toEqual([]);
  // An image, and a page that names its own slug, keep the spaces and accents of the path.
  expect([slugMayComeFrom('Data Dump', 'data dump/photo.png'), slugMayComeFrom('Équipe', 'équipe/note'), slugMayComeFrom('📌/data', '📌/data/note'), slugMayComeFrom('data.md', 'data.md')]).toEqual(['inside', 'inside', 'inside', 'unspelled']);
  expect([slugMayComeFrom('data', 'database'), slugMayComeFrom('data', 'people/data'), slugMayComeFrom('db-data', 'db-notes-ts', true)]).toEqual([null, null, null]);
});

for (const backend of testBackends()) {
  describe(`#13187 unreadable folders that hold no pages (${backend})`, () => {
    let engine: BrainEngine, close: () => Promise<void>, work: string, seq = 0;
    const locked: string[] = [];

    beforeAll(async () => {
      work = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-13187-')));
      if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        close = () => engine.disconnect();
      }
      await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    }, 180_000);
    afterEach(() => {
      _setVolumeRootProbeForTests(null);
      for (const path of locked.splice(0)) chmodSync(path, 0o755);
    });
    afterAll(async () => {
      await close?.();
      rmSync(work, { recursive: true, force: true });
    }, 60_000);

    async function brain(ignore = '', opts: { volume?: boolean } = {}) {
      const sourceId = `pageless-13187-${++seq}`, repo = join(work, `repo-${seq}`), alice = join(repo, 'people', 'alice-example.md');
      if (opts.volume) _setVolumeRootProbeForTests(dir => dir === repo);
      mkdirSync(dirname(alice), { recursive: true });
      git(repo, 'init', '-q');
      writeFileSync(join(repo, '.gitignore'), ignore);
      writeFileSync(alice, page('Alice Example', 'A synthetic note.'));
      const commit = (...paths: string[]) => { git(repo, 'add', '--', ...paths); git(repo, 'commit', '-qm', 'notes', '--', ...paths); return git(repo, 'rev-parse', 'HEAD'); };
      const first = commit('.gitignore', 'people');
      await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', [sourceId, repo]);
      return {
        repo, alice, sourceId, first, commit,
        lock(folder: string, mode = 0o000) {
          const path = join(repo, folder);
          mkdirSync(path, { recursive: true });
          chmodSync(path, 0o755); // two spellings are one folder on a macOS disk, already locked
          writeFileSync(join(path, 'data.bin'), 'x');
          chmodSync(path, mode);
          locked.push(path);
        },
        addBob() {
          writeFileSync(join(repo, 'people', 'bob-example.md'), page('Bob Example', 'Met [[people/alice-example]].\n\n## Timeline\n\n- **2026-01-05** | Synthetic kickoff'));
          return commit('people');
        },
        async sync(extra: Record<string, unknown> = {}) {
          const lines: string[] = [];
          const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
          try {
            const result = await withEnv({ GBRAIN_HOME: work }, () => performSync(engine, { repoPath: repo, sourceId, noPull: true, noEmbed: true, concurrency: 1, ...extra } as never));
            const [row] = await engine.executeRaw<{ last_commit: string | null }>('SELECT last_commit FROM sources WHERE id = $1', [sourceId]);
            return { outcome: [result.status, result.reason ?? null, row!.last_commit], stderr: lines.join('\n') };
          } finally { spy.mockRestore(); }
        },
        links: async (slug: string) => (await engine.getLinks(slug, { sourceId })).map(link => link.to_slug).sort(),
      };
    }

    testChmod('a first sync at the root of a volume finishes beside lost+found and says it was skipped', async () => {
      const b = await brain('', { volume: true });
      b.lock('lost+found');
      const run = await b.sync();
      expect(run.outcome).toEqual(['first_sync', null, b.first]);
      expect(run.stderr).toContain('skipped 1 folder(s) this account cannot open, because they hold no pages: lost+found (volume system folder)');
      expect((await b.sync()).outcome).toEqual(['up_to_date', null, b.first]);
      const second = b.addBob();
      expect((await b.sync({ full: true })).outcome.slice(1)).toEqual([null, second]);
    }, 120_000);

    for (const [name, folder, ignore, volume, mode, reason] of [
      ['lost+found at the root of a volume', 'lost+found', '', true, 0o000, 'volume system folder'],
      ['an ignored folder', 'db-data', 'db-data/\n', false, 0o000, 'ignored by Git'],
      ['a folder inside an ignored one', 'infra/pg/db-data', 'infra/\n', false, 0o000, 'ignored by Git'],
      ['an ignored folder that lists but refuses its files', 'db-data', 'db-data/\n', false, 0o444, 'ignored by Git'],
      ['an ignored folder with a name beyond ASCII', 'données', 'données/\n', false, 0o000, 'ignored by Git'],
    ] as const) {
      testChmod(`a later sync saves links and timeline beside ${name}`, async () => {
        const b = await brain(ignore, { volume });
        await b.sync();
        b.lock(folder, mode);
        const second = b.addBob();
        const run = await b.sync();
        expect(run.outcome).toEqual(['synced', null, second]);
        expect(run.stderr).toContain(`${folder} (${reason})`);
        expect(await b.links('people/bob-example')).toEqual(['people/alice-example']);
        expect((await engine.getTimeline('people/bob-example', { sourceId: b.sourceId })).map(entry => entry.summary)).toEqual(['Synthetic kickoff']);
        expect((await b.sync()).outcome).toEqual(['up_to_date', null, second]);
      }, 120_000);
    }

    testChmod('a working-tree sync finishes beside lost+found', async () => {
      const b = await brain('', { volume: true });
      await b.sync();
      b.lock('lost+found');
      appendFileSync(b.alice, 'An edit not committed yet.\n');
      expect((await b.sync({ workingTree: true })).outcome.slice(0, 2)).toEqual(['synced', null]);
    }, 120_000);

    testChmod('the working-tree listing of a managed brain goes on beside both, and still refuses at a folder of its own', async () => {
      const b = await brain('db-data/\n', { volume: true });
      const [source] = await engine.executeRaw<Record<string, unknown>>('SELECT * FROM sources WHERE id = $1', [b.sourceId]);
      const discover = () => discoverManagedSync(engine, { workingTree: true }, { binding: { owner_epoch: '1', topology_generation: '1' }, root: b.repo, gitRoot: b.repo,
        sourceId: b.sourceId, source, incarnation: String(source!.incarnation) } as never);
      b.lock('lost+found');
      b.lock('db-data');
      expect(await discover()).toBeDefined();
      b.lock('meetings');
      await expect(discover()).rejects.toThrow('1 path(s) could not be checked on disk');
    }, 120_000);

    testChmod('extract, the dream backlinks and takes phases, go on beside both', async () => {
      const b = await brain('db-data/\n', { volume: true });
      await b.sync();
      b.addBob();
      await b.sync({ noExtract: true });
      b.lock('lost+found');
      b.lock('db-data');
      await runExtractCore(engine, { dir: b.repo, mode: 'links', sourceId: b.sourceId, quiet: true } as never);
      expect(await b.links('people/bob-example')).toEqual(['people/alice-example']);
      expect(await runPhaseBacklinks(b.repo, false, engine)).toMatchObject({ status: 'ok', details: { gaps: 1 } });
      expect(findBacklinkGaps(b.repo).map(gap => gap.targetPage)).toEqual(['people/alice-example.md']);
      await extractTakesFromFs(engine, { repoPath: b.repo, sourceId: b.sourceId } as never);
    }, 120_000);

    for (const [name, note, folder, ignore] of [
      ['at the root', 'postgres.md', 'postgres', 'postgres/\n'],
      ['with a name that changes in its slug', 'people/Orders DB.md', 'people/Orders DB', 'people/Orders DB/\n'],
    ] as const) {
      testChmod(`a committed page beside an ignored folder of the same name stops nothing: ${name}`, async () => {
        const b = await brain(ignore);
        writeFileSync(join(b.repo, note), page('Database Example', 'A synthetic note.'));
        b.commit(note);
        await b.sync();
        b.lock(folder);
        const second = b.addBob();
        expect((await b.sync()).outcome).toEqual(['synced', null, second]);
        expect(await b.links('people/bob-example')).toEqual(['people/alice-example']);
        expect(await runPhaseBacklinks(b.repo, false, engine, b.sourceId)).toMatchObject({ status: 'ok' });
        expect(await runPhaseBacklinks(b.repo, false, engine)).toMatchObject({ status: 'ok' });
        await engine.putPage(`${pathToSlug(folder)}/runbook-example`, { type: 'note', title: 'Runbook Example', compiled_truth: 'A synthetic note.', timeline: '', frontmatter: {} }, { sourceId: b.sourceId });
        appendFileSync(b.alice, 'Another line.\n');
        b.commit('people/alice-example.md');
        await expectStops(b, second);
        for (const sourceId of [b.sourceId, undefined]) expect(await runPhaseBacklinks(b.repo, false, engine, sourceId)).toMatchObject({ status: 'fail' });
      }, 120_000);
    }

    testChmod("another source's pages under the same folder name stop nothing", async () => {
      const other = await brain(), b = await brain('data/\n');
      mkdirSync(join(other.repo, 'data'));
      writeFileSync(join(other.repo, 'data', 'metrics-example.md'), page('Metrics Example', 'A synthetic note.'));
      other.commit('data');
      await other.sync();
      await b.sync();
      b.lock('data');
      const readers = [
        () => makeBacklinksHandler(engine)({ data: { dir: b.repo } } as never),
        () => runExtractCore(engine, { dir: b.repo, mode: 'all', sourceId: b.sourceId, quiet: true } as never),
        () => extractTakesFromFs(engine, { repoPath: b.repo, sourceId: b.sourceId } as never),
      ];
      const cycle = async () => (await withEnv({ GBRAIN_HOME: work }, () => runCycle(engine, { brainDir: b.repo, sourceId: b.sourceId, phases: ['backlinks'], stamp: 'none' } as never))).phases.map(phase => phase.status);
      for (const read of readers) await read();
      expect(await cycle()).toEqual(['ok']);
      // A source with no folder on this machine could have imported it here, so only a reader that knows its own source goes on.
      await engine.executeRaw('UPDATE sources SET local_path = NULL WHERE id = $1', [other.sourceId]);
      expect(await cycle()).toEqual(['ok']);
      await expect(readers[0]!()).rejects.toThrow('EACCES');
    }, 120_000);

    testChmod('a folder kept out with sync.exclude does not stop the backlinks scan', async () => {
      const b = await brain();
      await b.sync();
      b.lock('db-data');
      expect(await runPhaseBacklinks(b.repo, false, engine, b.sourceId)).toMatchObject({ status: 'fail' });
      await engine.setConfig('sync.exclude', 'db-data/**');
      try {
        expect(await runPhaseBacklinks(b.repo, false, engine, b.sourceId)).toMatchObject({ status: 'ok' });
        await makeBacklinksHandler(engine)({ data: { dir: b.repo } } as never);
      } finally { await engine.setConfig('sync.exclude', ''); }
    }, 120_000);

    /** The sync stops and the recorded commit stays at `anchor`. */
    async function expectStops(b: Awaited<ReturnType<typeof brain>>, anchor: string | null, extra: Record<string, unknown> = {}) {
      expect((await b.sync(extra)).outcome).toEqual(['partial', 'unreadable_paths', anchor]);
    }

    for (const [name, folder, ignore] of [
      ['a folder that is not ignored', 'meetings', ''],
      ['a lost+found that is not at the root of a volume', 'lost+found', ''],
      ['a folder whose contents, not itself, are ignored', 'meetings', 'meetings/*\n!meetings/kept-example.md\n'],
    ] as const) {
      testChmod(`control: ${name} still stops every reader`, async () => {
        const b = await brain(ignore);
        await b.sync();
        b.lock(folder);
        b.addBob();
        await expectStops(b, b.first);
        await expect(runExtractCore(engine, { dir: b.repo, mode: 'links', sourceId: b.sourceId, quiet: true } as never)).rejects.toThrow('Cannot read');
        expect(await runPhaseBacklinks(b.repo, false, engine)).toMatchObject({ status: 'fail' });
        expect(() => findBacklinkGaps(b.repo)).toThrow('EACCES');
        expect(() => assertNoPhysicalRootOverlap(b.repo)).toThrow('EACCES');
      }, 120_000);
    }

    testChmod('control: a first sync beside an unreadable folder of its own records no commit', async () => {
      const b = await brain();
      b.lock('meetings');
      await expectStops(b, null);
    }, 120_000);

    for (const staged of [false, true]) {
      testChmod(`control: an ignored folder with a committed page still stops sync${staged ? ' once its removal is staged' : ''}`, async () => {
        const b = await brain('meetings/\nMEETINGS/\n', { volume: true });
        for (const folder of ['meetings', 'lost+found']) {
          mkdirSync(join(b.repo, folder));
          writeFileSync(join(b.repo, folder, 'kickoff-example.md'), page('Kickoff Example', 'A synthetic note.'));
        }
        git(b.repo, 'add', '-f', 'meetings', 'lost+found');
        git(b.repo, 'commit', '-qm', 'kickoff');
        if (staged) git(b.repo, 'rm', '-rq', '--cached', 'meetings', 'lost+found');
        for (const folder of ['meetings', 'MEETINGS', 'lost+found']) b.lock(folder);
        expect(['meetings', 'MEETINGS', 'lost+found'].map(folder => pagelessReason(b.repo, folder))).toEqual([null, null, null]);
        await expectStops(b, null);
        expect(() => findBacklinkGaps(b.repo)).toThrow('EACCES');
      }, 120_000);
    }

    testChmod('control: a page imported from an ignored folder keeps stopping sync, and its page and link stay', async () => {
      const b = await brain('private/\n');
      mkdirSync(join(b.repo, 'private'));
      writeFileSync(join(b.repo, 'private', 'carol-example.md'), page('Carol Example', 'A synthetic note.'));
      appendFileSync(b.alice, 'Met [[private/carol-example]].\n');
      const imported = b.commit('people');
      await b.sync({ includeGitignored: true });
      await runExtractCore(engine, { dir: b.repo, mode: 'links', sourceId: b.sourceId, quiet: true } as never);
      expect(await b.links('people/alice-example')).toEqual(['private/carol-example']);
      b.lock('private');
      appendFileSync(b.alice, 'Another line.\n');
      b.commit('people');
      await expectStops(b, imported);
      await expectStops(b, imported, { full: true });
      expect(await runPhaseBacklinks(b.repo, false, engine)).toMatchObject({ status: 'fail' });
      expect(await b.links('people/alice-example')).toEqual(['private/carol-example']);
      expect(await engine.getPage('private/carol-example', { sourceId: b.sourceId })).not.toBeNull();
    }, 120_000);

    testChmod('control: a page imported from an ignored folder of a source below the repository root keeps stopping sync', async () => {
      const b = await brain('private/\n'), notes = join(b.repo, 'notes');
      mkdirSync(join(notes, 'private'), { recursive: true });
      writeFileSync(join(notes, 'dana-example.md'), page('Dana Example', 'A synthetic note.'));
      writeFileSync(join(notes, 'private', 'carol-example.md'), page('Carol Example', 'A synthetic note.'));
      const imported = b.commit('notes/dana-example.md');
      await engine.executeRaw('UPDATE sources SET local_path = $2 WHERE id = $1', [b.sourceId, notes]);
      await b.sync({ repoPath: notes, includeGitignored: true });
      expect(await engine.getPage('private/carol-example', { sourceId: b.sourceId })).not.toBeNull();
      b.lock('notes/private');
      appendFileSync(join(notes, 'dana-example.md'), 'Another line.\n');
      await expectStops(b, imported, { repoPath: notes, workingTree: true });
      b.commit('notes/dana-example.md');
      await expectStops(b, imported, { repoPath: notes });
      const entry = { path: 'notes/private', code: 'EACCES', message: 'EACCES', isDir: true };
      const may = (scope?: string) => entriesThatMayHoldPages(engine, [entry], { root: b.repo, scope, sourceId: b.sourceId });
      expect(await may()).toEqual([entry]);
      await engine.executeRaw('UPDATE sources SET local_path = NULL WHERE id = $1', [b.sourceId]);
      expect(await may('notes')).toEqual([entry]);
      expect(await may('people')).toEqual([]);
    }, 120_000);

    testChmod("sources add goes on beside lost+found, and names an ignored folder that could hold another brain's checkout", async () => {
      const b = await brain('db-data/\n', { volume: true });
      b.lock('lost+found');
      expect(() => assertNoPhysicalRootOverlap(b.repo)).not.toThrow();
      b.lock('db-data');
      expect(() => assertNoPhysicalRootOverlap(b.repo)).toThrow("This account cannot open db-data (EACCES), so gbrain cannot tell whether another brain's checkout is inside it.");
    }, 120_000);

    for (const managed of [false, true]) testChmod(`a claim on the host names the folder, and the automatic claim of a remote page write does not (${managed ? 'managed' : 'classic'})`, async () => {
      const b = await brain('db-data/\n');
      b.lock('db-data');
      const setManaged = (enabled: boolean) => engine.executeRaw('UPDATE persistence_brain SET enabled = $1 WHERE singleton = 1', [enabled]);
      const refused = async (automatic: boolean) => {
        const error = await withEnv({ GBRAIN_HOME: work }, () => claimWorktree(engine, b.sourceId, b.repo, undefined, undefined, { automatic })).then(() => null, error => error);
        expect(error).toMatchObject({ code: 'recovery_required', detail: 'unreadable_folder' });
        return `${error.message} ${error.suggestion}`;
      };
      try {
        if (managed) { await setManaged(true); await withEnv({ GBRAIN_HOME: work }, () => registerLocalWriter(engine, 'cli')); }
        expect(await refused(false)).toContain('This account cannot open db-data (EACCES)');
        const remote = await refused(true);
        for (const secret of ['db-data', b.repo]) expect(remote).not.toContain(secret);
      } finally { await setManaged(false); }
    }, 120_000);

    testChmod('control: a first sync of a source Git ignores stops at an unreadable folder of it', async () => {
      const b = await brain('scratch/\n'), corpus = join(b.repo, 'scratch', 'corpus');
      mkdirSync(corpus, { recursive: true });
      writeFileSync(join(corpus, 'dana-example.md'), page('Dana Example', 'A synthetic note.'));
      b.lock('scratch/corpus/notes');
      await expectStops(b, null, { srcSubpath: 'scratch/corpus' });
      expect(await engine.getPage('scratch/corpus/dana-example', { sourceId: b.sourceId })).not.toBeNull();
      expect(pagelessReason(b.repo, 'scratch/corpus/notes')).toBe('ignored by Git');
      expect(pagelessReason(b.repo, 'scratch/corpus/notes', { scope: 'scratch/corpus' })).toBeNull();
    }, 120_000);

    testChmod("control: a source that only the operator's own Git settings ignore stops at an unreadable folder of it", async () => {
      const b = await brain('private/\n'), corpus = join(b.repo, 'scratch', 'corpus'), home = join(work, `home-${seq}`);
      mkdirSync(join(home, 'git'), { recursive: true });
      writeFileSync(join(home, 'git', 'ignore'), 'scratch/\n');
      mkdirSync(corpus, { recursive: true });
      writeFileSync(join(corpus, 'dana-example.md'), page('Dana Example', 'A synthetic note.'));
      b.lock('scratch/corpus/private');
      expect(pagelessReason(b.repo, 'scratch/corpus/private', { scope: 'scratch/corpus' })).toBe('ignored by Git');
      await withEnv({ XDG_CONFIG_HOME: home, HOME: home }, async () => {
        expect(pagelessReason(b.repo, 'scratch/corpus/private', { scope: 'scratch/corpus' })).toBeNull();
        await expectStops(b, null, { srcSubpath: 'scratch/corpus' });
      });
    }, 120_000);

    testChmod("control: a folder ignored only until the operator's own Git settings apply stops sync, since import reads it", async () => {
      const b = await brain(), home = join(work, `home-${seq}`);
      mkdirSync(join(home, 'git'), { recursive: true });
      writeFileSync(join(home, 'git', 'ignore'), 'data/\n');
      mkdirSync(join(b.repo, 'data'));
      writeFileSync(join(b.repo, 'data', 'dana-example.md'), page('Dana Example', 'A synthetic note.'));
      b.lock('data');
      await withEnv({ XDG_CONFIG_HOME: home, HOME: home }, async () => {
        expect(pagelessReason(b.repo, 'data')).toBe('ignored by Git');
        writeFileSync(join(home, '.gitconfig'), '[core]\n\texcludesFile = /dev/null\n');
        expect(pagelessReason(b.repo, 'data')).toBeNull();
        await expectStops(b, null);
        chmodSync(join(b.repo, 'data'), 0o755);
        expect((await b.sync()).outcome).toEqual(['first_sync', null, b.first]);
        expect(await engine.getPage('data/dana-example', { sourceId: b.sourceId })).not.toBeNull();
      });
    }, 120_000);

    test('Git ignoring a folder means what import leaves out, wherever the rule is written', async () => {
      const b = await brain('root-rule/\n'), home = join(work, `home-${seq}`), folders = ['root-rule', 'global-rule', 'exclude-rule', 'nested/rule', 'nested/kept', 'star', 'plain'];
      mkdirSync(join(home, 'git'), { recursive: true });
      writeFileSync(join(home, 'git', 'ignore'), 'global-rule/\n');
      mkdirSync(join(b.repo, '.git', 'info'), { recursive: true });
      writeFileSync(join(b.repo, '.git', 'info', 'exclude'), 'exclude-rule/\nkept/\nstar/*\n!star/dana-example.md\n');
      for (const folder of folders) {
        mkdirSync(join(b.repo, folder), { recursive: true });
        writeFileSync(join(b.repo, folder, 'dana-example.md'), page('Dana Example', 'A synthetic note.'));
      }
      writeFileSync(join(b.repo, 'nested', '.gitignore'), 'rule/\n!kept/\n');
      await withEnv({ XDG_CONFIG_HOME: home, HOME: home }, async () => {
        const imported = collectSyncableFiles(b.repo).map(file => relative(b.repo, dirname(file)));
        expect(folders.filter(folder => pagelessReason(b.repo, folder) === null)).toEqual(folders.filter(folder => imported.includes(folder)));
        expect(folders.filter(folder => imported.includes(folder))).toEqual(['nested/kept', 'star', 'plain']);
      });
    }, 120_000);

    testChmod('control: a committed page counts whatever the case or accent form of its folder name, and no other page does', async () => {
      const KELVIN = '\u212Ait'; // lower-cases to "kit"
      const b = await brain(`équipe/\n${'équipe/'.normalize('NFD')}\nkit/\nstraße/\n数据库/\n`);
      for (const folder of ['ÉQUIPE', KELVIN, 'STRAẞE']) {
        mkdirSync(join(b.repo, folder));
        writeFileSync(join(b.repo, folder, 'kickoff-example.md'), page('Kickoff Example', 'A synthetic note.'));
      }
      git(b.repo, 'add', '-f', '--', 'ÉQUIPE', KELVIN, 'STRAẞE');
      git(b.repo, 'commit', '-qm', 'kickoff');
      git(b.repo, 'rm', '-rq', '--cached', '--', 'ÉQUIPE', KELVIN, 'STRAẞE');
      for (const folder of ['équipe', 'équipe'.normalize('NFD'), 'kit', 'straße']) {
        b.lock(folder);
        expect(git(b.repo, 'check-ignore', folder)).not.toBe('');
        expect([folder, pagelessReason(b.repo, folder)]).toEqual([folder, null]);
      }
      b.lock('数据库');
      expect(pagelessReason(b.repo, '数据库')).toBe('ignored by Git');
      for (const path of locked.slice(0, -1)) chmodSync(path, 0o755);
      const kickoff = git(b.repo, 'rev-parse', 'HEAD');
      git(b.repo, 'reset', '-q');
      expect((await b.sync()).outcome).toEqual(['first_sync', null, kickoff]);
    }, 120_000);

    testChmod("control: a page that has the unreadable folder's own slug stops sync, whatever its recorded path says or leaves out", async () => {
      const b = await brain('data/\n data/\nsecret.md\n');
      mkdirSync(join(b.repo, 'data'));
      writeFileSync(join(b.repo, 'data', '📌.md'), page('Pinned Example', 'A synthetic note.'));
      writeFileSync(join(b.repo, 'secret.md'), page('Secret Example', 'A synthetic note.'));
      await b.sync({ includeGitignored: true });
      expect(await engine.getPage('data', { sourceId: b.sourceId })).not.toBeNull();
      b.lock('data');
      b.addBob();
      await expectStops(b, b.first);
      const refused = (path: string, isDir = true) => ({ path, code: 'EACCES', message: 'EACCES', isDir });
      const may = (entry: ReturnType<typeof refused>) => entriesThatMayHoldPages(engine, [entry], { root: b.repo, sourceId: b.sourceId });
      const record = (path: string | null) => engine.executeRaw("UPDATE pages SET source_path = $2 WHERE source_id = $1 AND slug = 'data'", [b.sourceId, path]);
      await record(null);
      expect(await may(refused('data'))).toEqual([refused('data')]);
      await record(' data/📌.md');
      expect(await may(refused(' data'))).toEqual([refused(' data')]);
      await record('data.md');
      expect(await may(refused('data'))).toEqual([refused('data')]);
      writeFileSync(join(b.repo, 'data.md'), page('Data Example', 'A synthetic note.'));
      expect(await may(refused('data'))).toEqual([]);
      expect(await may(refused('secret.md', false))).toEqual([refused('secret.md', false)]);
      await record('/another/machine/data/📌.md');
      expect(await may(refused('data'))).toEqual([refused('data')]);
    }, 120_000);

    testChmod('deleting the page that lies beside a skipped folder of the same name syncs, and its link goes', async () => {
      const b = await brain('store-beside/\n');
      writeFileSync(join(b.repo, 'store-beside.md'), page('Store Example', 'A synthetic note.'));
      appendFileSync(b.alice, 'Met [[store-beside]].\n');
      b.commit('people', 'store-beside.md');
      await b.sync({ noExtract: false });
      b.lock('store-beside');
      git(b.repo, 'rm', '-q', 'store-beside.md');
      b.addBob();
      git(b.repo, 'commit', '-qm', 'notes');
      expect((await b.sync({ noExtract: false })).outcome).toEqual(['synced', null, git(b.repo, 'rev-parse', 'HEAD')]);
      expect(await engine.getPage('store-beside', { sourceId: b.sourceId })).toBeNull();
      expect(await b.links('people/alice-example')).toEqual([]);
    }, 120_000);

    testChmod('control: a page with no recorded path stops extraction at an ignored folder whose name leaves no trace in a slug, and its link stays', async () => {
      const b = await brain('📌/\n');
      mkdirSync(join(b.repo, '📌'));
      writeFileSync(join(b.repo, '📌', 'topic-example.md'), page('Topic Example', 'A synthetic note.'));
      appendFileSync(b.alice, 'Met [[topic-example]].\n');
      b.commit('people');
      await b.sync({ includeGitignored: true });
      await engine.executeRaw("UPDATE pages SET source_path = NULL WHERE source_id = $1 AND slug = 'topic-example'", [b.sourceId]);
      const extract = () => runExtractCore(engine, { dir: b.repo, mode: 'links', sourceId: b.sourceId, quiet: true } as never);
      await extract();
      expect(await b.links('people/alice-example')).toEqual(['topic-example']);
      b.lock('📌');
      await expect(extract()).rejects.toThrow('Cannot read');
      expect(await b.links('people/alice-example')).toEqual(['topic-example']);
    }, 120_000);

    for (const [name, ignored, stored] of [
      ['imported as a single file, which records only its name', '📌', { slug: 'topic-example', path: 'topic-example.md' }],
      ['whose folder was renamed since', 'data-dump', { slug: 'data-dump/topic-example', path: 'Data Dump/topic-example.md' }],
      ['whose folder was renamed since, with another note at its old path', 'data-dump', { slug: 'data-dump/topic-example', path: 'Data Dump/topic-example.md', another: true }],
      ['imported from an .mdx file, which no link pass reads', 'data-dump', { slug: 'data-dump/topic-example', path: 'Data Dump/topic-example.mdx', another: true }],
      ['with the slug of the folder, imported from an .mdx file', 'data', { slug: 'data', path: 'data.mdx', file: '📌.md', another: true }],
    ] as const) testChmod(`control: a page ${name}, stops extraction at its folder, and its link stays`, async () => {
      const b = await brain(`${ignored}/\n`);
      mkdirSync(join(b.repo, ignored));
      writeFileSync(join(b.repo, ignored, 'file' in stored ? stored.file : 'topic-example.md'), page('Topic Example', 'A synthetic note.'));
      appendFileSync(b.alice, `Met [[${stored.slug}]].\n`);
      b.commit('people');
      await b.sync({ includeGitignored: true });
      expect((await engine.executeRaw('UPDATE pages SET source_path = $2 WHERE source_id = $1 AND slug = $3 RETURNING 1', [b.sourceId, stored.path, stored.slug])).length).toBe(1);
      const extract = () => runExtractCore(engine, { dir: b.repo, mode: 'links', sourceId: b.sourceId, quiet: true } as never);
      await extract();
      expect(await b.links('people/alice-example')).toEqual([stored.slug]);
      if ('another' in stored) {
        mkdirSync(dirname(join(b.repo, stored.path)), { recursive: true });
        writeFileSync(join(b.repo, stored.path), page('Other Example', 'A synthetic note.'));
      }
      b.lock(ignored);
      await expect(extract()).rejects.toThrow('Cannot read');
      expect(await b.links('people/alice-example')).toEqual([stored.slug]);
    }, 120_000);

    testChmod('control: a run that names no source counts the pages of default, wherever its own folder lies', async () => {
      const b = await brain('unnamed-data/\n'), elsewhere = await brain();
      b.lock('unnamed-data');
      const entry = { path: 'unnamed-data', code: 'EACCES', message: 'EACCES', isDir: true };
      const [before] = await engine.executeRaw<{ local_path: string | null }>("SELECT local_path FROM sources WHERE id = 'default'");
      try {
        await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [elsewhere.repo]);
        await engine.executeRaw("INSERT INTO pages (source_id, slug, type, title, compiled_truth, source_path) VALUES ('default', 'unnamed-data/topic-example', 'note', 'Topic Example', 'A synthetic note.', 'unnamed-data/topic-example.md')");
        expect(await entriesThatMayHoldPages(engine, [entry], { root: b.repo })).toEqual([entry]);
        expect(await entriesThatMayHoldPages(engine, [entry], { root: b.repo, sourceId: b.sourceId })).toEqual([]);
      } finally {
        await engine.executeRaw("DELETE FROM pages WHERE source_id = 'default' AND slug = 'unnamed-data/topic-example'");
        await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [before!.local_path]);
      }
    }, 120_000);

    testChmod('control: the backlinks scan stops at an unreadable folder that only sync leaves out', async () => {
      const b = await brain();
      await b.sync();
      b.lock('vendor');
      expect(await runPhaseBacklinks(b.repo, false, engine, b.sourceId)).toMatchObject({ status: 'fail' });
    }, 120_000);

    testChmod("control: sync and sources add stop at a user's folder that only looks like one of the system", async () => {
      const b = await brain();
      await b.sync();
      b.addBob();
      for (const [folder, owned] of [['LOST+FOUND', true], ['lost+found', false], ['lost+found/projects', true]] as const) {
        _setVolumeRootProbeForTests(dir => dir === b.repo, () => owned);
        b.lock(folder);
        expect(pagelessReason(b.repo, folder)).toBeNull();
        await expectStops(b, b.first);
        expect(() => assertNoPhysicalRootOverlap(b.repo)).toThrow(`This account cannot open ${folder} (EACCES)`);
        for (const path of locked.splice(0)) chmodSync(path, 0o755);
        rmSync(join(b.repo, folder.split('/')[0]!), { recursive: true });
      }
    }, 120_000);

    testChmod("control: sync and sources add stop at any other system's volume folder, and at a lost+found that lets other accounts in", async () => {
      const b = await brain('', { volume: true });
      await b.sync();
      b.addBob();
      for (const [folder, mode] of [['System Volume Information', 0o000], ['$RECYCLE.BIN', 0o000], ['lost+found', 0o001], ['lost+found', 0o010], ['lost+found', 0o033]] as const) {
        b.lock(folder, mode);
        expect([folder, mode, isVolumeSystemFolder(b.repo, folder), pagelessReason(b.repo, folder)]).toEqual([folder, mode, false, null]);
        const run = await b.sync();
        expect(run.outcome).toEqual(['partial', 'unreadable_paths', b.first]);
        expect(run.stderr).toContain(`${folder}/**`);
        expect(() => assertNoPhysicalRootOverlap(b.repo)).toThrow(`This account cannot open ${folder} (EACCES)`);
        for (const path of locked.splice(0)) { chmodSync(path, 0o755); rmSync(path, { recursive: true }); }
      }
      for (const folder of ['.Trashes', '.TemporaryItems']) {
        b.lock(folder);
        expect(pagelessReason(b.repo, folder)).toBeNull();
        expect(() => assertNoPhysicalRootOverlap(b.repo)).toThrow(`This account cannot open ${folder} (EACCES)`);
        for (const path of locked.splice(0)) { chmodSync(path, 0o755); rmSync(path, { recursive: true }); }
      }
    }, 120_000);

    testChmod('a stopped sync names the folder and both ways out, and leaving the folder out works', async () => {
      const b = await brain();
      b.lock('meetings');
      for (const full of [false, true]) {
        const run = await b.sync({ full });
        expect(run.outcome).toEqual(['partial', 'unreadable_paths', null]);
        expect(run.stderr).toContain('EACCES: meetings');
        expect(run.stderr).toContain('restore directory/file permissions');
        expect(run.stderr).toContain('If a folder holds no notes, add it to the sync.exclude config instead, for example meetings/**.');
      }
      const before = await engine.getConfig('sync.exclude');
      await engine.setConfig('sync.exclude', 'meetings/**');
      try {
        expect((await b.sync()).outcome).toEqual(['first_sync', null, b.first]);
        const second = b.addBob();
        expect((await b.sync()).outcome).toEqual(['synced', null, second]);
      } finally { await engine.setConfig('sync.exclude', before ?? ''); }
    }, 120_000);

    if (process.platform === 'linux') for (const [name, folder, lookalike, ignore] of [
      ['a backslash', 'odd\\child', 'odd/child', 'odd/child/\n'],
      ['a control character', 'odd\u0001child', 'odd?child', 'odd\\?child/\n'],
      ['a line break', 'odd\nchild', 'odd', 'odd/\nchild/\n'],
    ] as const) testChmod(`control: a folder with ${name} in its name is not taken for an ignored folder that reads the same`, async () => {
      const b = await brain(ignore);
      await b.sync();
      const [source] = await engine.executeRaw<Record<string, unknown>>('SELECT * FROM sources WHERE id = $1', [b.sourceId]);
      const discover = () => discoverManagedSync(engine, { workingTree: true }, { binding: { owner_epoch: '1', topology_generation: '1' }, root: b.repo, gitRoot: b.repo,
        sourceId: b.sourceId, source, incarnation: String(source!.incarnation) } as never);
      b.addBob();
      mkdirSync(dirname(join(b.repo, lookalike)), { recursive: true });
      b.lock(folder);
      for (const both of [false, true]) {
        if (both) b.lock(lookalike);
        await expectStops(b, b.first);
        await expectStops(b, b.first, { full: true });
        await expectStops(b, b.first, { workingTree: true });
        await expect(discover()).rejects.toThrow('could not be checked on disk');
      }
    }, 120_000);

    testChmod('control: an ignored folder whose name could be read as another path still stops sync', async () => {
      for (const folder of ['db\\data', 'db\tdata']) {
        const b = await brain('db*data/\n');
        await b.sync();
        b.lock(folder);
        b.addBob();
        expect(pagelessReason(b.repo, folder)).toBeNull();
        await expectStops(b, b.first);
      }
    }, 120_000);

    testChmod('control: a page saved into an ignored folder without a recorded file still stops sync', async () => {
      const b = await brain('Media Notes/\n');
      await b.sync();
      await engine.putPage('media-notes/clip-example', { type: 'note', title: 'Clip Example', compiled_truth: 'A synthetic note.', timeline: '', frontmatter: {} }, { sourceId: b.sourceId });
      b.lock('Media Notes');
      b.addBob();
      await expectStops(b, b.first);
    }, 120_000);

    testChmod('control: --include-gitignored asks for the ignored folder, so it still stops', async () => {
      const b = await brain('private/\n');
      b.lock('private');
      await expectStops(b, null, { includeGitignored: true });
    }, 120_000);

    testChmod('control: when Git cannot answer, the folder may hold pages', async () => {
      const b = await brain('db-data/\n');
      b.lock('db-data');
      expect(pagelessReason(b.repo, 'db-data')).toBe('ignored by Git');
      writeFileSync(join(b.repo, '.git', 'index'), 'not an index');
      expect(pagelessReason(b.repo, 'db-data')).toBeNull();
    }, 120_000);
  });
}
