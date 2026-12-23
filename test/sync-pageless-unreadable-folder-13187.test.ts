/**
 * #13187: the system's own `lost+found` at the root of a volume must not stop sync, link extraction, `gbrain dream` or
 * `sources add`. Every other folder that cannot be opened still does (#12104, #12922), also one Git ignores, and the
 * message then says how to leave it out. So does a `lost+found` with a committed or staged-for-removal file, or one that
 * live pages may have come from.
 *
 * Seam: `_setVolumeRootProbeForTests` names the volume root, since a test cannot mount a disk. `chmod 000` stands for a
 * folder of another account, so the file skips as root and on Windows. Synthetic fixtures only.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { findBacklinkGaps } from '../src/commands/backlinks.ts';
import { runExtractCore } from '../src/commands/extract.ts';
import { walkEngineMarkdownFiles } from '../src/commands/extract-tree.ts';
import { performSync } from '../src/commands/sync.ts';
import { excludeFolderHint, isSubtreeExcludedDir } from '../src/commands/sync/uncheckable.ts';
import { runCycle, runPhaseBacklinks } from '../src/core/cycle.ts';
import { extractTakesFromFs } from '../src/core/cycle/extract-takes.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { makeBacklinksHandler } from '../src/core/minions/handlers/backlinks.ts';
import { _setVolumeRootProbeForTests, entriesThatMayHoldPages, isMadeByMkfs, isPagelessFolder, isVolumeSystemFolder } from '../src/core/pageless-folder.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { discoverManagedSync } from '../src/core/persistence/sync-discovery.ts';
import { assertNoPhysicalRootOverlap } from '../src/core/persistence/physical-root-record.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { matchesAnyGlob } from '../src/core/sync.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const testChmod = process.platform !== 'win32' && (process.getuid?.() ?? 1) !== 0 ? test : test.skip;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const page = (title: string, body: string) => `---\ntitle: ${title}\ntype: person\n---\n\n${body}\n`;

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
      expect(run.stderr).toContain('skipped a folder this account cannot open, because it holds no pages: lost+found (volume system folder)');
      expect((await b.sync()).outcome).toEqual(['up_to_date', null, b.first]);
      const second = b.addBob();
      expect((await b.sync({ full: true })).outcome.slice(1)).toEqual([null, second]);
    }, 120_000);

    testChmod('a later sync saves links and timeline beside lost+found', async () => {
      const b = await brain('', { volume: true });
      await b.sync();
      b.lock('lost+found');
      const second = b.addBob();
      const run = await b.sync();
      expect(run.outcome).toEqual(['synced', null, second]);
      expect(run.stderr).toContain('lost+found (volume system folder)');
      expect(await b.links('people/bob-example')).toEqual(['people/alice-example']);
      expect((await engine.getTimeline('people/bob-example', { sourceId: b.sourceId })).map(entry => entry.summary)).toEqual(['Synthetic kickoff']);
      expect((await b.sync()).outcome).toEqual(['up_to_date', null, second]);
    }, 120_000);

    testChmod('a working-tree sync finishes beside lost+found', async () => {
      const b = await brain('', { volume: true });
      await b.sync();
      b.lock('lost+found');
      appendFileSync(b.alice, 'An edit not committed yet.\n');
      expect((await b.sync({ workingTree: true })).outcome.slice(0, 2)).toEqual(['synced', null]);
    }, 120_000);

    testChmod('the working-tree listing of a managed brain goes on beside lost+found, and still refuses at a folder of its own', async () => {
      const b = await brain('db-data/\n', { volume: true });
      const [source] = await engine.executeRaw<Record<string, unknown>>('SELECT * FROM sources WHERE id = $1', [b.sourceId]);
      const discover = () => discoverManagedSync(engine, { workingTree: true }, { binding: { owner_epoch: '1', topology_generation: '1' }, root: b.repo, gitRoot: b.repo,
        sourceId: b.sourceId, source, incarnation: String(source!.incarnation) } as never);
      b.lock('lost+found');
      b.lock('db-data'); // Git does not open an ignored folder to list what is new
      expect(await discover()).toBeDefined();
      b.lock('meetings');
      await expect(discover()).rejects.toThrow('1 path(s) could not be checked on disk');
    }, 120_000);

    testChmod('extract, the dream backlinks and takes phases, go on beside lost+found', async () => {
      const b = await brain('', { volume: true });
      await b.sync();
      b.addBob();
      await b.sync({ noExtract: true });
      b.lock('lost+found');
      await runExtractCore(engine, { dir: b.repo, mode: 'links', sourceId: b.sourceId, quiet: true } as never);
      expect(await b.links('people/bob-example')).toEqual(['people/alice-example']);
      expect(await runPhaseBacklinks(b.repo, false, engine)).toMatchObject({ status: 'ok', details: { gaps: 1 } });
      expect(findBacklinkGaps(b.repo).map(gap => gap.targetPage)).toEqual(['people/alice-example.md']);
      await extractTakesFromFs(engine, { repoPath: b.repo, sourceId: b.sourceId } as never);
    }, 120_000);

    testChmod("another source's pages from a lost+found stop only a reader that names no source", async () => {
      const other = await brain(), b = await brain('', { volume: true });
      mkdirSync(join(other.repo, 'lost+found'));
      writeFileSync(join(other.repo, 'lost+found', 'metrics-example.md'), page('Metrics Example', 'A synthetic note.'));
      other.commit('lost+found');
      await other.sync();
      await b.sync();
      b.lock('lost+found');
      try {
        await runExtractCore(engine, { dir: b.repo, mode: 'all', sourceId: b.sourceId, quiet: true } as never);
        await extractTakesFromFs(engine, { repoPath: b.repo, sourceId: b.sourceId } as never);
        const cycle = await withEnv({ GBRAIN_HOME: work }, () => runCycle(engine, { brainDir: b.repo, sourceId: b.sourceId, phases: ['backlinks'], stamp: 'none' } as never));
        expect(cycle.phases.map(phase => phase.status)).toEqual(['ok']);
        await expect(makeBacklinksHandler(engine)({ data: { dir: b.repo } } as never)).rejects.toThrow('EACCES');
      } finally { await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [other.sourceId]); }
      await makeBacklinksHandler(engine)({ data: { dir: b.repo } } as never);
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
      ['an ignored folder', 'db-data', 'db-data/\n'],
      ['a folder inside an ignored one', 'infra/pg/db-data', 'infra/\n'],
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
      testChmod(`control: a lost+found with a committed page still stops sync${staged ? ' once its removal is staged' : ''}, in any letter case`, async () => {
        for (const folder of ['lost+found', 'LOST+FOUND']) {
          const b = await brain('', { volume: true });
          mkdirSync(join(b.repo, folder));
          writeFileSync(join(b.repo, folder, 'kickoff-example.md'), page('Kickoff Example', 'A synthetic note.'));
          b.commit(folder);
          if (staged) git(b.repo, 'rm', '-rq', '--cached', folder);
          b.lock('lost+found');
          expect(isPagelessFolder(b.repo, 'lost+found')).toBe(false);
          await expectStops(b, null);
          expect(() => findBacklinkGaps(b.repo)).toThrow('EACCES');
        }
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

    testChmod('control: a link to a page in an ignored folder stays while a bare README lies at its recorded path', async () => {
      const b = await brain('docs/README/\n');
      mkdirSync(join(b.repo, 'docs', 'README'), { recursive: true });
      writeFileSync(join(b.repo, 'docs', 'README', '📌.md'), page('Pinned Example', 'A synthetic note.'));
      appendFileSync(b.alice, 'Met [[docs/readme]].\n');
      b.commit('people');
      await b.sync({ includeGitignored: true });
      expect((await engine.executeRaw("UPDATE pages SET source_path = 'docs/README.md' WHERE source_id = $1 AND slug = 'docs/readme' RETURNING 1", [b.sourceId])).length).toBe(1);
      const extract = () => runExtractCore(engine, { dir: b.repo, mode: 'links', sourceId: b.sourceId, quiet: true } as never);
      await extract();
      expect(await b.links('people/alice-example')).toEqual(['docs/readme']);
      writeFileSync(join(b.repo, 'docs', 'README.md'), '# Docs\n');
      b.lock('docs/README');
      await expect(extract()).rejects.toThrow('Cannot read');
      expect(await b.links('people/alice-example')).toEqual(['docs/readme']);
    }, 120_000);

    testChmod('control: a page that may come from lost+found stops every reader, however it is recorded', async () => {
      const b = await brain('', { volume: true });
      await b.sync();
      b.lock('lost+found');
      b.addBob();
      const entry = { path: 'lost+found', code: 'EACCES', message: 'EACCES', isDir: true };
      const may = (opts: { scope?: string; sourceId?: string } = { sourceId: b.sourceId }) => entriesThatMayHoldPages(engine, [entry], { root: b.repo, ...opts });
      expect(await may()).toEqual([]);
      for (const [slug, path, kind] of [
        ['lostfound/carol-example', 'lost+found/carol-example.md', 'markdown'],
        ['people/carol-example', ' Lost+Found/carol-example.md', 'markdown'],
        ['people/carol-example', '/another/machine/lost+found/carol-example.md', 'markdown'],
        ['lostfound/carol-example', null, 'markdown'],
        ['lostfound', null, 'markdown'],
        ['lost+found/photo.png', null, 'image'],
        ['mnt-lostfound-tool-ts', null, 'code'],
      ] as const) {
        await engine.executeRaw("INSERT INTO pages (source_id, slug, type, title, compiled_truth, source_path, page_kind) VALUES ($1, $2, 'note', 'Carol Example', 'A synthetic note.', $3, $4)", [b.sourceId, slug, path, kind]);
        expect([slug, path, await may()]).toEqual([slug, path, [entry]]);
        expect(await may({})).toEqual([entry]);
        await expectStops(b, b.first);
        await expect(runExtractCore(engine, { dir: b.repo, mode: 'links', sourceId: b.sourceId, quiet: true } as never)).rejects.toThrow('Cannot read');
        expect(await runPhaseBacklinks(b.repo, false, engine, b.sourceId)).toMatchObject({ status: 'fail' });
        await engine.executeRaw('DELETE FROM pages WHERE source_id = $1 AND slug = $2', [b.sourceId, slug]);
      }
      expect(await may()).toEqual([]);
      // A source whose own folder is the lost+found, or lies in it, records nothing of that name.
      expect(await may({ sourceId: b.sourceId, scope: 'lost+found' })).toEqual([entry]);
      expect(await may({ sourceId: b.sourceId, scope: 'lost+found/notes' })).toEqual([entry]);
      expect(await may({ sourceId: b.sourceId, scope: 'people' })).toEqual([]);
      await engine.executeRaw('UPDATE sources SET local_path = $2 WHERE id = $1', [b.sourceId, join(b.repo, 'lost+found', 'notes')]);
      expect(await may()).toEqual([entry]);
    }, 120_000);

    testChmod('control: a page imported from the lost+found of a volume below the repository root keeps stopping sync', async () => {
      const b = await brain(), notes = join(b.repo, 'notes');
      _setVolumeRootProbeForTests(dir => dir === notes);
      mkdirSync(join(notes, 'lost+found'), { recursive: true });
      writeFileSync(join(notes, 'dana-example.md'), page('Dana Example', 'A synthetic note.'));
      const imported = b.commit('notes/dana-example.md');
      await engine.executeRaw('UPDATE sources SET local_path = $2 WHERE id = $1', [b.sourceId, notes]);
      await b.sync({ repoPath: notes });
      b.lock('notes/lost+found');
      appendFileSync(join(notes, 'dana-example.md'), 'Another line.\n');
      const second = b.commit('notes/dana-example.md');
      expect((await b.sync({ repoPath: notes })).outcome).toEqual(['synced', null, second]);
      await engine.putPage('lostfound/carol-example', { type: 'note', title: 'Carol Example', compiled_truth: 'A synthetic note.', timeline: '', frontmatter: {} }, { sourceId: b.sourceId });
      appendFileSync(join(notes, 'dana-example.md'), 'One more line.\n');
      await expectStops(b, second, { repoPath: notes, workingTree: true });
      b.commit('notes/dana-example.md');
      await expectStops(b, second, { repoPath: notes });
      expect(imported).not.toBe(second);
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
    }, 120_000);

    testChmod("control: a source that only the operator's own Git settings ignore stops at an unreadable folder of it", async () => {
      const b = await brain('private/\n'), corpus = join(b.repo, 'scratch', 'corpus'), home = join(work, `home-${seq}`);
      mkdirSync(join(home, 'git'), { recursive: true });
      writeFileSync(join(home, 'git', 'ignore'), 'scratch/\n');
      mkdirSync(corpus, { recursive: true });
      writeFileSync(join(corpus, 'dana-example.md'), page('Dana Example', 'A synthetic note.'));
      b.lock('scratch/corpus/private');
      await withEnv({ XDG_CONFIG_HOME: home, HOME: home }, async () => {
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
        writeFileSync(join(home, '.gitconfig'), '[core]\n\texcludesFile = /dev/null\n');
        await expectStops(b, null);
        chmodSync(join(b.repo, 'data'), 0o755);
        expect((await b.sync()).outcome).toEqual(['first_sync', null, b.first]);
        expect(await engine.getPage('data/dana-example', { sourceId: b.sourceId })).not.toBeNull();
      });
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
        expect(isPagelessFolder(b.repo, folder)).toBe(false);
        await expectStops(b, b.first);
        expect(() => assertNoPhysicalRootOverlap(b.repo)).toThrow(`This account cannot open ${folder} (EACCES)`);
        for (const path of locked.splice(0)) chmodSync(path, 0o755);
        rmSync(join(b.repo, folder.split('/')[0]!), { recursive: true });
      }
    }, 120_000);

    testChmod('control: a lost+found that mkfs did not make for root stops sync and sources add', async () => {
      expect(isMadeByMkfs({ uid: 0, ino: 11 })).toBe(true);
      const b = await brain();
      b.lock('lost+found');
      // An owner this system cannot name, a folder root made later, and a disk mounted on the name.
      for (const made of [{ uid: 65534, ino: 11 }, { uid: 1000, ino: 11 }, { uid: 0, ino: 12 }, { uid: 0, ino: 2 }]) {
        _setVolumeRootProbeForTests(dir => dir === b.repo, () => isMadeByMkfs(made));
        expect([made, isVolumeSystemFolder(b.repo, 'lost+found')]).toEqual([made, false]);
        await expectStops(b, null);
        expect(() => assertNoPhysicalRootOverlap(b.repo)).toThrow('This account cannot open lost+found (EACCES)');
      }
    }, 120_000);

    testChmod('control: a disk mounted on a folder named lost+found stops sync and sources add', async () => {
      const b = await brain(), mount = join(b.repo, 'lost+found');
      _setVolumeRootProbeForTests(dir => dir === b.repo || dir === mount);
      b.lock('lost+found');
      await expectStops(b, null);
      expect(() => assertNoPhysicalRootOverlap(b.repo)).toThrow('This account cannot open lost+found (EACCES)');
    }, 120_000);

    testChmod('control: a walk that starts at a lost+found it cannot open is refused', async () => {
      const b = await brain('', { volume: true });
      b.lock('lost+found');
      await expect(walkEngineMarkdownFiles(engine, join(b.repo, 'lost+found'), b.sourceId)).rejects.toThrow('Cannot read');
    }, 120_000);

    testChmod("control: sync and sources add stop at any other system's volume folder, and at a lost+found that lets other accounts in", async () => {
      const b = await brain('', { volume: true });
      await b.sync();
      b.addBob();
      for (const [folder, mode] of [['System Volume Information', 0o000], ['$RECYCLE.BIN', 0o000], ['lost+found', 0o001], ['lost+found', 0o010], ['lost+found', 0o033]] as const) {
        b.lock(folder, mode);
        expect([folder, mode, isVolumeSystemFolder(b.repo, folder)]).toEqual([folder, mode, false]);
        const run = await b.sync();
        expect(run.outcome).toEqual(['partial', 'unreadable_paths', b.first]);
        expect(run.stderr).toContain(`${folder}/**`);
        expect(() => assertNoPhysicalRootOverlap(b.repo)).toThrow(`This account cannot open ${folder} (EACCES)`);
        for (const path of locked.splice(0)) { chmodSync(path, 0o755); rmSync(path, { recursive: true }); }
      }
      for (const folder of ['.Trashes', '.TemporaryItems']) {
        b.lock(folder);
        expect(isPagelessFolder(b.repo, folder)).toBe(false);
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

    test('no example is printed for a folder name that sync.exclude would read as a pattern or a list', () => {
      const hint = (path: string) => excludeFolderHint([{ path, code: 'EACCES', message: 'EACCES', isDir: true }]);
      for (const name of ['data,archive', 'notes*', 'a?b', ' data', 'x'.repeat(300)]) expect([name, hint(name)]).toEqual([name, ' If a folder holds no notes, add it to the sync.exclude config instead.']);
      for (const name of ['Data Dump (old)', '[draft] {a}', 'données', 'db.data', 'lost+found', '$RECYCLE.BIN']) {
        const [, pattern] = /for example (.*)\.$/.exec(hint(name))!;
        expect([name, pattern, isSubtreeExcludedDir(name, path => matchesAnyGlob(path, [pattern!]))]).toEqual([name, `${name}/**`, true]);
        expect(matchesAnyGlob('people/alice-example.md', [pattern!])).toBe(false);
      }
    });

    testChmod('the way out it names works for a source below the repository root', async () => {
      const b = await brain(), notes = join(b.repo, 'notes');
      mkdirSync(notes);
      writeFileSync(join(notes, 'dana-example.md'), page('Dana Example', 'A synthetic note.'));
      const first = b.commit('notes');
      await engine.executeRaw('UPDATE sources SET local_path = $2 WHERE id = $1', [b.sourceId, notes]);
      await b.sync({ repoPath: notes });
      b.lock('notes/db-data');
      appendFileSync(join(notes, 'dana-example.md'), 'Another line.\n');
      const [source] = await engine.executeRaw<Record<string, unknown>>('SELECT * FROM sources WHERE id = $1', [b.sourceId]);
      const discover = discoverManagedSync(engine, { workingTree: true }, { binding: { owner_epoch: '1', topology_generation: '1' }, root: notes, gitRoot: b.repo,
        sourceId: b.sourceId, source, incarnation: String(source!.incarnation) } as never);
      expect((await discover.then(() => null, error => error)).why).toContain('for example db-data/**.');
      for (const workingTree of [true, false]) {
        if (!workingTree) b.commit('notes/dana-example.md');
        const run = await b.sync({ repoPath: notes, workingTree });
        expect(run.outcome).toEqual(['partial', 'unreadable_paths', first]);
        expect(run.stderr).toContain('for example db-data/**.');
      }
      expect((await b.sync({ repoPath: notes, exclude: ['db-data/**'] })).outcome).toEqual(['synced', null, git(b.repo, 'rev-parse', 'HEAD')]);
    }, 120_000);

    if (process.platform === 'linux') for (const [name, folder, lookalike] of [
      ['a backslash', 'odd\\lost+found', 'odd/lost+found'],
      ['a control character', 'odd\u0001/lost+found', 'odd?/lost+found'],
      ['a line break', 'odd\nlost+found', 'lost+found'],
    ] as const) testChmod(`control: a folder with ${name} in its path is not taken for a lost+found that reads the same`, async () => {
      const b = await brain();
      _setVolumeRootProbeForTests(dir => dir === b.repo || dirname(dir) === b.repo);
      await b.sync();
      const [source] = await engine.executeRaw<Record<string, unknown>>('SELECT * FROM sources WHERE id = $1', [b.sourceId]);
      const discover = () => discoverManagedSync(engine, { workingTree: true }, { binding: { owner_epoch: '1', topology_generation: '1' }, root: b.repo, gitRoot: b.repo,
        sourceId: b.sourceId, source, incarnation: String(source!.incarnation) } as never);
      b.addBob();
      mkdirSync(dirname(join(b.repo, lookalike)), { recursive: true });
      b.lock(folder);
      expect(isVolumeSystemFolder(b.repo, folder)).toBe(false);
      for (const both of [false, true]) {
        if (both) b.lock(lookalike);
        await expectStops(b, b.first);
        await expectStops(b, b.first, { full: true });
        await expectStops(b, b.first, { workingTree: true });
        await expect(discover()).rejects.toThrow('could not be checked on disk');
      }
    }, 120_000);

    testChmod('control: when Git cannot answer, lost+found may hold pages', async () => {
      const b = await brain('', { volume: true });
      b.lock('lost+found');
      expect(isPagelessFolder(b.repo, 'lost+found')).toBe(true);
      writeFileSync(join(b.repo, '.git', 'index'), 'not an index');
      expect(isPagelessFolder(b.repo, 'lost+found')).toBe(false);
    }, 120_000);
  });
}
