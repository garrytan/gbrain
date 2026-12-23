/**
 * #13299: a publish redaction writes its marker into the page and the page's file. `gbrain secrets restore` put the
 * original back in the page only, so a managed brain refused every later write to it, importing the file brought the
 * marker back, and a push refused any commit that held the restored value. Real repositories with a bare remote and
 * tokens built at runtime; PGLite, and Postgres when DATABASE_URL is set.
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runSecrets } from '../src/commands/secrets.ts';
import { replaceUnchangedFileSync } from '../src/core/atomic-write.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { commitAndPush } from '../src/core/git/commit-push.ts';
import { scanRange, stagedScanPublishRefusal } from '../src/core/git/range-secret-scan.ts';
import { secretPublishMaintenance, settlePublishRedactions } from '../src/core/git/redact-finish.ts';
import { importFromFile } from '../src/core/import-file.ts';
import { operationsByName } from '../src/core/operations.ts';
import { maintenanceAttribution } from '../src/core/persistence/attribution.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { restoreFiles } from '../src/core/secret-store/restore-files.ts';
import { backupDue, backupStatusFile, backupStore, readBackupStatus } from '../src/core/secret-store/backup.ts';
import { applyRestore, previewRestore } from '../src/core/secret-store/restore.ts';
import { readSpool, refreshAllowedCache, spoolDir, spoolOnce } from '../src/core/secret-store/spool.ts';
import { reveal, seal } from '../src/core/secret-store/store.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { createStorage } from '../src/core/storage.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const SLUG = 'notes/beta-example', FILE = `${SLUG}.md`;
const SAMPLE = 'ghp_' + 'Zt4q'.repeat(9), OTHER = 'ghp_' + 'Hm8w'.repeat(9);
const MARKER = /<REDACTED:([a-z0-9_]+):(ss_[0-9a-f]{12})>/;
const page = (title: string, body: string) => `---\ntype: note\ntitle: ${title}\n---\n\n${body}\n`;
const PAGE = page('Beta Example', `The sample id in the manual is ${SAMPLE}, printed on page 4.`);
const ENV = { DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined, GBRAIN_SECRETS_ON_PUSH: undefined, GBRAIN_SECRET_STORE_KEY: undefined, GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' };

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-restore-files-')));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const initRepo = (root: string) => {
  mkdirSync(join(root, 'notes'), { recursive: true });
  git(root, 'init', '-q', '-b', 'main'); git(root, 'config', 'user.name', 'Example'); git(root, 'config', 'user.email', 'example@example.invalid');
  writeFileSync(join(root, 'readme.md'), 'Start\n'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'start');
};
const commitAll = (root: string, message: string) => { if (git(root, 'status', '--porcelain')) { git(root, 'add', '-A'); git(root, 'commit', '-qm', message); } };
const addRemote = (root: string) => {
  const remote = join(dir, `${randomUUID()}.git`);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  git(root, 'remote', 'add', 'origin', remote);
  git(root, 'push', '-q', 'origin', `${git(root, 'rev-list', '--max-parents=0', 'HEAD')}:refs/heads/main`);
  git(root, 'fetch', '-q', 'origin'); git(root, 'branch', '-q', '--set-upstream-to=origin/main', 'main');
  return remote;
};
const text = (root: string, file = FILE) => readFileSync(join(root, file), 'utf8');
const body = async (engine: BrainEngine, slug = SLUG) => (await engine.getPage(slug, { sourceId: 'default' }))!.compiled_truth;
const publish = (root: string) => commitAndPush({ repo: root, cwd: root, paths: [], pushOnly: true, keepCheckout: true }).outcome;
const restore = async (engine: BrainEngine, id: string) => applyRestore(engine, id, (await previewRestore(engine, id)).hash, 'test');

/** Publishes the note to a new remote, which redacts it in the file and the page. Returns the marker's id and the remote. */
async function publishRedacted(engine: BrainEngine, root: string): Promise<{ id: string; remote: string }> {
  commitAll(root, 'add a note');
  const remote = addRemote(root);
  expect(publish(root)).toBe('pushed');
  await settlePublishRedactions(engine, root);
  const marker = MARKER.exec(text(root))!;
  expect(text(root)).not.toContain(SAMPLE);
  expect(await body(engine)).toContain(marker[0]);
  return { id: marker[2]!, remote };
}

test('a file moved aside for a write that then fails stays, also when another one took its place', () => {
  const file = join(dir, 'aside.md'), keepAs = join(dir, 'kept', 'aside.md');
  const was = Buffer.from('As it was.\n');
  for (const saved of [null, 'A save in between.\n']) {
    writeFileSync(file, was);
    let failed = false;
    const link = { ...fs }.linkSync;
    const links = spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      if (failed || to !== file) return link(from, to);
      failed = true;
      if (saved) writeFileSync(file, saved);
      throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
    });
    try { expect(() => replaceUnchangedFileSync(file, was, Buffer.from('New.\n'), keepAs)).toThrow(saved ? keepAs : /^EIO: i\/o error$/); } finally { links.mockRestore(); }
    expect(readFileSync(file, 'utf8')).toBe(saved ?? 'As it was.\n');
    expect(existsSync(keepAs) ? readFileSync(keepAs, 'utf8') : null).toBe(saved ? 'As it was.\n' : null);
  }
});

test('a file on a disk without hard links is left exactly as it is', () => {
  const file = join(dir, 'no-links.md'), was = Buffer.from('As it was.\n');
  writeFileSync(file, was);
  const { ino } = fs.statSync(file), sync = { ...fs }.fsyncSync;
  let syncs = 0, saved = false;
  // The fourth flush would be a copy into the file's place: an editor's save lands over it, and the disk then fails.
  const flushes = spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    if (++syncs !== 4) return sync(fd);
    saved = true;
    writeFileSync(`${file}.new`, 'The newer save.\n'); renameSync(`${file}.new`, file);
    throw Object.assign(new Error('EIO'), { code: 'EIO' });
  });
  const links = spyOn(fs, 'linkSync').mockImplementation(() => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); });
  try { expect(() => replaceUnchangedFileSync(file, was, Buffer.from('New.\n'), join(dir, 'kept', 'no-links.md'))).toThrow(); } finally { links.mockRestore(); flushes.mockRestore(); }
  expect(readFileSync(file, 'utf8')).toBe(saved ? 'The newer save.\n' : 'As it was.\n');
  expect(fs.statSync(file).ino).toBe(ino);
  expect(readFileSync(file).equals(was)).toBe(true);
  expect(fs.readdirSync(dir).filter(name => name.includes('.tmp.'))).toEqual([]);
});

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  const plain = (run: (b: { engine: BrainEngine; root: string }) => Promise<void>, content = PAGE) => {
    const home = mkdtempSync(join(dir, 'plain-')), root = join(home, 'brain');
    return withEnv({ ...ENV, GBRAIN_HOME: join(home, 'home') }, async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        initRepo(root);
        await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
        await note(engine, root, FILE, content);
        await run({ engine, root });
      } finally { await close(); }
    });
  };
  const note = async (engine: BrainEngine, root: string, file: string, content: string) => {
    writeFileSync(join(root, file), content);
    expect((await importFromFile(engine, join(root, file), file, { noEmbed: true })).status).toBe('imported');
  };
  const managed = (run: (b: { engine: BrainEngine; root: string; op: (name: string, params: Record<string, unknown>) => Promise<Record<string, unknown>> }) => Promise<void>) =>
    withEnv(ENV, () => managedBrain(async ({ engine, ctx, root }) => {
      await registerLocalWriter(engine, 'cli');
      const op = (name: string, params: Record<string, unknown>) =>
        operationsByName[name]!.handler(ctx, { request_id: randomUUID(), ...params }) as Promise<Record<string, unknown>>;
      await op('put_page', { slug: SLUG, content: PAGE });
      await settleManagedGitEffects(engine);
      await run({ engine, root, op });
    }, { databaseUrl, setup: ({ root }) => initRepo(root) }));

  describe(`secrets restore finishes the page's file (${backend})`, () => {
    test('managed brain: page and file get the original back, committed and pushed, and the page takes writes again', () => managed(async ({ engine, root, op }) => {
      const { id, remote } = await publishRedacted(engine, root);
      await engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled'");
      const preview = await previewRestore(engine, id);
      expect(preview.files).toMatchObject({ managed: true, checkout: 'here', files: [{ slug: SLUG, keep: null }] });
      expect(text(root)).toMatch(MARKER);

      const out = await restore(engine, id);
      expect(out.files).toMatchObject({ restored: [{ slug: SLUG }], left: [], commit: null });
      expect(await body(engine)).toContain(SAMPLE);
      expect(text(root)).toContain(SAMPLE);
      expect(text(root)).not.toMatch(MARKER);

      await op('add_tag', { slug: SLUG, tag: 'example' });
      await settleManagedGitEffects(engine);
      expect(git(root, 'status', '--porcelain')).toBe('');
      expect(git(remote, 'show', `main:${FILE}`)).toContain(SAMPLE);
      expect(await body(engine)).toContain(SAMPLE);
    }), 240_000);

    test('managed brain: a page an earlier release left stuck is finished by running the restore again', () => managed(async ({ engine, root, op }) => {
      const { id, remote } = await publishRedacted(engine, root);
      const redacted = text(root);
      const real = join(root, '..', 'aside');
      renameSync(join(root, FILE), real);
      await restore(engine, id);
      renameSync(real, join(root, FILE));
      expect(text(root)).toBe(redacted);
      expect(await body(engine)).toContain(SAMPLE);
      await expect(op('add_tag', { slug: SLUG, tag: 'example' })).rejects.toMatchObject({ code: 'source_changed' });

      const preview = await previewRestore(engine, id);
      expect(preview.pages).toEqual([]);
      expect(preview.files.files).toMatchObject([{ slug: SLUG, keep: null }]);
      const { files } = await restore(engine, id);
      expect(files).toMatchObject({ restored: [{ slug: SLUG }], left: [] });
      expect(text(root)).toContain(SAMPLE);
      expect(files.commit).toBe(`gbrain git commit-push --path ${root} -m 'Restore ${id}' -- ${join(root, FILE)}`);
      expect(commitAndPush({ repo: root, cwd: root, paths: [join(root, FILE)], message: `Restore ${id}` }).outcome).toBe('committed_local');
      expect(publish(root)).toBe('pushed');
      expect(git(remote, 'show', `main:${FILE}`)).toContain(SAMPLE);
      await op('add_tag', { slug: SLUG, tag: 'example' });
    }), 240_000);

    test('managed brain: a file with another edit keeps its bytes, and the step it names finishes it', () => managed(async ({ engine, root, op }) => {
      const { id } = await publishRedacted(engine, root);
      appendFileSync(join(root, FILE), '\nA line being written.\n');
      const edited = text(root);
      const out = await restore(engine, id);
      expect(text(root)).toBe(edited);
      expect(out.files.restored).toEqual([]);
      expect(out.files.left).toMatchObject([{ slug: SLUG, reason: 'it differs from the page in more than the marker' }]);
      expect(out.files.left[0]!.next).toContain(`gbrain repair file-drift --source default --slug ${SLUG} --prefer file`);

      writeFileSync(join(root, FILE), edited.replace(MARKER, SAMPLE));
      const scope = await resolveRepairScope(engine, 'default');
      const run = async (expect?: string) => (await repairRunner(engine, { apply: !!expect, noEmbed: true, logger: { info() {}, warn() {}, error() {} } }))
        .run('file-drift', scope, { explicit: true, sourceFlag: 'default', slugs: [SLUG], prefer: 'file', expect });
      expect((await run((await run()).preview_hash)).applied).toBe(1);
      expect(await body(engine)).toContain('A line being written.');
      expect(await body(engine)).toContain(SAMPLE);
      await op('add_tag', { slug: SLUG, tag: 'example' });
      expect(text(root)).toContain('A line being written.');
    }), 240_000);

    test('plain checkout: the file gets its exact bytes back and the next push carries it, with a new secret still redacted', () => plain(async ({ engine, root }) => {
      const before = text(root);
      const { id, remote } = await publishRedacted(engine, root);
      const out = await restore(engine, id);
      expect(out.files).toMatchObject({ checkout: 'here', restored: [{ slug: SLUG, path: join(root, FILE) }], left: [] });
      expect(out.files.commit).toContain(`gbrain git commit-push --path ${root}`);
      expect(text(root)).toBe(before);
      expect(await body(engine)).toContain(SAMPLE);

      writeFileSync(join(root, 'notes/gamma-example.md'), `Old key ${OTHER}, to rotate.\n`);
      git(root, 'add', '-A'); git(root, 'commit', '-qm', `restore ${SAMPLE}`);
      expect(publish(root)).toBe('pushed');
      expect(git(remote, 'show', `main:${FILE}`)).toContain(SAMPLE);
      expect(git(remote, 'log', '-1', '--format=%s', 'main')).toBe(`restore ${SAMPLE}`);
      expect(git(remote, 'show', 'main:notes/gamma-example.md')).toMatch(MARKER);
      expect(git(remote, 'log', '-p', 'main')).not.toContain(OTHER);
      expect(text(root)).toBe(before);
    }, `\uFEFF${PAGE.replaceAll('\n', '\r\n')}`), 240_000);

    test('plain checkout: a file with another edit is left alone, and the restore run again finishes it', () => plain(async ({ engine, root }) => {
      const { id } = await publishRedacted(engine, root);
      const redacted = text(root);
      appendFileSync(join(root, FILE), '\nA line being written.\n');
      const edited = text(root);
      expect((await restore(engine, id)).files).toMatchObject({ restored: [], left: [{ slug: SLUG, reason: 'it differs from the page in more than the marker' }], commit: null });
      expect(text(root)).toBe(edited);
      expect(await body(engine)).toContain(SAMPLE);
      writeFileSync(join(root, FILE), redacted);
      expect((await restore(engine, id)).files).toMatchObject({ restored: [{ slug: SLUG }], left: [] });
      expect(text(root)).toBe(PAGE);
    }), 240_000);

    test('plain checkout: an edit after the preview refuses the apply; a symlink and bytes that are not UTF-8 stay as they are', () => plain(async ({ engine, root }) => {
      const { id } = await publishRedacted(engine, root);
      const redacted = text(root);
      const { hash } = await previewRestore(engine, id);
      appendFileSync(join(root, FILE), '\nLate edit.\n');
      await expect(applyRestore(engine, id, hash, 'test')).rejects.toMatchObject({ code: 'preview_changed' });
      expect(await body(engine)).toMatch(MARKER);

      const bytes = Buffer.concat([Buffer.from(redacted), Buffer.from([0xff, 0x0a])]);
      writeFileSync(join(root, FILE), bytes);
      expect((await previewRestore(engine, id)).files.files).toMatchObject([{ keep: 'it is not UTF-8 text' }]);
      await restore(engine, id);
      expect(readFileSync(join(root, FILE)).equals(bytes)).toBe(true);

      writeFileSync(join(root, 'notes/target.txt'), redacted);
      rmSync(join(root, FILE)); symlinkSync('target.txt', join(root, FILE));
      expect((await restore(engine, id)).files.left).toMatchObject([{ reason: 'it is a symbolic link' }]);
      expect(text(root, 'notes/target.txt')).toBe(redacted);
    }), 240_000);

    test('plain checkout: a save that lands while the restore writes keeps its bytes', () => plain(async ({ engine, root }) => {
      const { id } = await publishRedacted(engine, root);
      const { files } = await previewRestore(engine, id);
      expect(files.files).toMatchObject([{ keep: null }]);
      const redacted = text(root);
      const late = new (class extends RegExp {
        [Symbol.replace](given: string, by: never): string {
          appendFileSync(join(root, FILE), '\nA line saved just now.\n');
          return super[Symbol.replace](given, by);
        }
      })(MARKER.source, 'g');
      const out = await restoreFiles(engine, 'default', id, files, late, SAMPLE);
      expect(text(root)).toBe(`${redacted}\nA line saved just now.\n`);
      expect(out).toMatchObject({ restored: [], left: [{ slug: SLUG, reason: 'it changed since the preview' }] });
    }), 240_000);

    test('plain checkout: saves that complete while the new file takes its place are kept, both of them', () => plain(async ({ engine, root }) => {
      const { id } = await publishRedacted(engine, root);
      const { hash } = await previewRestore(engine, id);
      const file = join(root, FILE), first = `${text(root)}\nThe first save.\n`, second = 'The second save.\n';
      const { renameSync: rename, linkSync: link } = { ...fs };
      let saves = 0;
      const renames = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (saves === 0 && (from === file || to === file)) { saves = 1; writeFileSync(file, first); }
        rename(from, to);
      });
      const links = spyOn(fs, 'linkSync').mockImplementation((from, to) => {
        if (saves === 1 && to === file) { saves = 2; writeFileSync(file, second); }
        link(from, to);
      });
      try {
        const { left } = (await applyRestore(engine, id, hash, 'test')).files;
        const beside = left[0]?.reason.split(" text is in ")[1];
        expect([text(root), beside ? readFileSync(beside, 'utf8') : 'no other copy']).toEqual([second, first]);
      } finally { renames.mockRestore(); links.mockRestore(); }
    }), 240_000);

    test('plain checkout: what an editor writes to the file it still has open is kept', () => plain(async ({ engine, root }) => {
      const { id } = await publishRedacted(engine, root);
      const redacted = text(root), open = fs.openSync(join(root, FILE), 'a');
      const { restored } = (await restore(engine, id)).files;
      fs.writeSync(open, 'Written after the restore.\n'); fs.closeSync(open);
      const { previous } = restored[0] as { previous?: string };
      expect(previous ? readFileSync(previous, 'utf8') : text(root)).toBe(`${redacted}Written after the restore.\n`);
      expect(text(root)).toBe(PAGE);
      const later = spyOn(Date, 'now').mockImplementation(((now: number) => () => now + 30 * 86_400_000)(Date.now()));
      try { await secretPublishMaintenance(engine); } finally { later.mockRestore(); }
      expect(existsSync(previous!)).toBe(true);
      expect(previous).toStartWith(join(root, '.git', 'gbrain', 'replaced'));
      expect(git(root, 'status', '--porcelain')).toBe(`M ${FILE}`);
    }), 240_000);

    test('managed brain: a captured page restores the file its URI names, never a copy at the slug path', () => managed(async ({ engine, root }) => {
      const { id } = await publishRedacted(engine, root);
      const redacted = text(root), captured = join(root, 'inbox/captured-example.md');
      const stamped = redacted.includes('\nslug:') ? redacted : redacted.replace('---\n', `---\nslug: ${SLUG}\n`);
      const edited = `${stamped}\nA line only this file has.\n`;
      mkdirSync(join(root, 'inbox'));
      writeFileSync(captured, edited);
      commitAll(root, 'capture');
      await engine.transaction(async tx => withCoordinatedWrite(tx, ['default'], () =>
        tx.executeRaw("UPDATE pages SET source_path=NULL, source_uri=$1 WHERE source_id='default' AND slug=$2", [pathToFileURL(captured).href, SLUG]), await maintenanceAttribution(tx)));

      const out = await restore(engine, id);
      expect(readFileSync(captured, 'utf8')).toBe(edited);
      expect(text(root)).toBe(redacted);
      expect(out.files).toMatchObject({ restored: [], left: [{ path: captured, reason: 'it differs from the page in more than the marker' }] });

      writeFileSync(captured, stamped);
      expect((await restore(engine, id)).files).toMatchObject({ restored: [{ path: captured }], left: [] });
      expect(readFileSync(captured, 'utf8')).toContain(SAMPLE);
      expect(text(root)).toBe(redacted);
    }), 240_000);

    test('a value restored in one source is still stopped in a push from another repository', () => plain(async ({ engine, root }) => {
      const { id } = await publishRedacted(engine, root);
      await restore(engine, id);
      const other = join(root, '..', 'other');
      initRepo(other);
      await engine.executeRaw("INSERT INTO sources(id,name,local_path) VALUES('other','other',$1)", [other]);
      await refreshAllowedCache(engine);
      writeFileSync(join(other, FILE), PAGE); commitAll(other, 'a page of its own');
      const remote = addRemote(other), base = git(other, 'rev-parse', 'origin/main');
      expect(scanRange(other, base, 'HEAD').findings.map(f => f.path)).toEqual([FILE]);
      await withEnv({ GBRAIN_SECRETS_ON_PUSH: 'refuse' }, async () => { expect(() => publish(other)).toThrow(/notes\/beta-example\.md/); });
      expect(publish(other)).toBe('pushed');
      expect(git(remote, 'log', '-p', 'main')).not.toContain(SAMPLE);

      writeFileSync(join(root, FILE), PAGE); commitAll(root, 'restore the note');
      expect(publish(root)).toBe('pushed');
      expect(text(root)).toBe(PAGE);
    }), 240_000);

    test("managed brain: another host's checkout path never lets a push from an unrelated repository here carry the value", () => managed(async ({ engine, root }) => {
      const { id } = await publishRedacted(engine, root);
      const other = join(root, '..', 'unrelated');
      initRepo(other);
      await engine.executeRaw(`INSERT INTO persistence_host_bindings (worktree_id,host_id,local_path,coordination_path)
        SELECT worktree_id,$1::uuid,$2,coordination_path FROM persistence_host_bindings`, [randomUUID(), other]);
      await restore(engine, id);
      writeFileSync(join(other, FILE), PAGE); commitAll(other, 'a page of its own');
      addRemote(other);
      expect(scanRange(other, 'origin/main', 'HEAD').findings.map(f => f.path)).toEqual([FILE]);
      commitAll(root, 'restore the note');
      expect(git(root, 'show', `HEAD:${FILE}`)).toContain(SAMPLE);
      expect(scanRange(root, 'origin/main', 'HEAD').findings).toEqual([]);
    }), 240_000);

    test('two values the store already held: each restore finishes page and file, by the id the file shows', () => plain(async ({ engine, root }) => {
      for (const value of [SAMPLE, OTHER]) await seal(engine, { sourceId: 'default', rule: 'earlier_rule', value });
      commitAll(root, 'add a note');
      addRemote(root);
      expect(publish(root)).toBe('pushed');
      await settlePublishRedactions(engine, root);
      const [first, second] = [...text(root).matchAll(new RegExp(MARKER.source, 'g'))].map(m => m[2]!);
      expect((await restore(engine, second!)).files).toMatchObject({ restored: [{ slug: SLUG }], left: [] });
      expect(text(root)).toContain(OTHER);
      expect((await restore(engine, first!)).files).toMatchObject({ restored: [{ slug: SLUG }], left: [] });
      expect(text(root)).toBe(page('Beta Example', `First ${SAMPLE}, then ${OTHER}.`));
    }, page('Beta Example', `First ${SAMPLE}, then ${OTHER}.`)), 240_000);

    test('a managed checkout that is away is named as such', () => managed(async ({ engine, root }) => {
      const { id } = await publishRedacted(engine, root);
      renameSync(root, `${root}-away`);
      try { expect((await previewRestore(engine, id)).files).toMatchObject({ managed: true, checkout: 'elsewhere', files: [] }); }
      finally { renameSync(`${root}-away`, root); }
    }), 240_000);

    test('a value redacted before under another id or rule: page and file both get it back', () => plain(async ({ engine, root }) => {
      const held = await seal(engine, { sourceId: 'default', rule: 'earlier_rule', value: SAMPLE });
      commitAll(root, 'add a note');
      addRemote(root);
      expect(publish(root)).toBe('pushed');
      await settlePublishRedactions(engine, root);
      const inFile = MARKER.exec(text(root))!;
      expect(inFile[2]).not.toBe(held.id);
      expect(await body(engine)).toContain(`<REDACTED:earlier_rule:${held.id}>`);

      const out = await restore(engine, held.id);
      expect(out.files).toMatchObject({ restored: [{ slug: SLUG }], left: [] });
      expect(text(root)).toBe(PAGE);
      expect(await body(engine)).toContain(SAMPLE);
    }), 240_000);

    test('a brain whose files are in sync.repo_path: page and file get it back, and the next push carries it', () => plain(async ({ engine, root }) => {
      await engine.executeRaw("UPDATE sources SET local_path=NULL WHERE id='default'");
      await engine.setConfig('sync.repo_path', root);
      const { id, remote } = await publishRedacted(engine, root);
      expect((await restore(engine, id)).files).toMatchObject({ checkout: 'here', restored: [{ slug: SLUG }], left: [] });
      expect(text(root)).toBe(PAGE);
      expect(await body(engine)).toContain(SAMPLE);
      commitAll(root, 'restore the id');
      expect(publish(root)).toBe('pushed');
      expect(git(remote, 'show', `main:${FILE}`)).toContain(SAMPLE);
    }), 240_000);

    test('a push from sync.repo_path that only maintenance finishes: the restore still finds page and file', () => plain(async ({ engine, root }) => {
      await engine.executeRaw("UPDATE sources SET local_path=NULL WHERE id='default'");
      await engine.setConfig('sync.repo_path', root);
      commitAll(root, 'add a note');
      addRemote(root);
      expect(publish(root)).toBe('pushed');
      await secretPublishMaintenance(engine);
      const [marker, , id] = MARKER.exec(text(root))!;
      expect(await body(engine)).toContain(marker);
      expect((await restore(engine, id!)).files).toMatchObject({ restored: [{ slug: SLUG }], left: [] });
      expect(text(root)).toBe(PAGE);
      expect(await body(engine)).toContain(SAMPLE);
    }), 240_000);

    test("a push from a source inside sync.repo_path leaves the default source's page of that name alone", () => plain(async ({ engine, root }) => {
      mkdirSync(join(root, 'team'));
      await note(engine, root, 'team/gamma.md', page('Gamma', `Another text with ${OTHER} in it.`));
      await engine.executeRaw("UPDATE sources SET local_path=NULL WHERE id='default'");
      await engine.setConfig('sync.repo_path', root);
      await engine.executeRaw("INSERT INTO sources (id,name,local_path) VALUES ('team-example','team-example',$1)", [join(root, 'team')]);
      const theirs = page('Gamma', `The team's text with ${OTHER}.`);
      writeFileSync(join(root, 'team/gamma.md'), theirs);
      expect((await importFromFile(engine, join(root, 'team/gamma.md'), 'gamma.md', { noEmbed: true, sourceId: 'team-example' })).status).toBe('imported');
      commitAll(root, 'add a team note');
      addRemote(root);
      expect(publish(root)).toBe('pushed');
      await settlePublishRedactions(engine, root);
      const marker = MARKER.exec(text(root, 'team/gamma.md'))!;
      expect((await engine.getPage('gamma', { sourceId: 'team-example' }))!.compiled_truth).toContain(marker[0]);
      expect(await body(engine, 'team/gamma')).toBe(`Another text with ${OTHER} in it.`);
      expect(await body(engine)).toMatch(MARKER);
    }), 240_000);

    test("a sync.repo_path that is another source's tree, or not on this machine, gives no file to write", () => plain(async ({ engine, root }) => {
      const { id } = await publishRedacted(engine, root);
      const redacted = text(root);
      await engine.executeRaw("UPDATE sources SET local_path=NULL WHERE id='default'");
      await engine.setConfig('sync.repo_path', `${root}-away`);
      expect((await previewRestore(engine, id)).files).toMatchObject({ checkout: 'elsewhere', files: [] });
      await engine.setConfig('sync.repo_path', root);
      await engine.executeRaw("INSERT INTO sources (id,name,local_path) VALUES ('team-example','team-example',$1)", [join(root, 'notes')]);
      expect((await previewRestore(engine, id)).files).toMatchObject({ checkout: 'here', files: [] });
      await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='team-example'", [root]);
      expect((await restore(engine, id)).files).toMatchObject({ checkout: 'none', restored: [], left: [] });
      expect(text(root)).toBe(redacted);
    }), 240_000);

    test('another host of the brain finishes the file by either id, also for a value redacted before the upgrade', () => plain(async ({ engine, root }) => {
      const held = await seal(engine, { sourceId: 'default', rule: 'earlier_rule', value: SAMPLE });
      commitAll(root, 'add a note');
      addRemote(root);
      expect(publish(root)).toBe('pushed');
      await settlePublishRedactions(engine, root);
      const inFile = MARKER.exec(text(root))![2]!, redacted = text(root);
      const [entry] = readSpool();
      expect(entry).toMatchObject({ id: inFile, duplicate_of: held.id, alias_stored: true });
      const places = () => engine.executeRaw('SELECT entry_id,path,line FROM secret_store_occurrence WHERE slug IS NULL');
      const recorded = await places();
      expect(recorded).toMatchObject([{ entry_id: held.id, path: FILE }]);
      // An older version, or a publish cut short before it noted the place: only this host's spool knows the duplicate, until maintenance runs here.
      const storage = await createStorage({ backend: 'local', bucket: 'b', localPath: join(root, '..', 'bucket') });
      for (const older of [true, false]) {
        if (older) await engine.executeRaw("UPDATE secret_store_occurrence SET created_by='publish redact (spooled)' WHERE slug IS NULL");
        else await engine.executeRaw('DELETE FROM secret_store_occurrence WHERE slug IS NULL');
        const local = { ...entry, alias_stored: undefined, ...(older ? {} : { occurrences: [] }) }, file = join(spoolDir(), `${inFile}.json`);
        writeFileSync(file, JSON.stringify({ ...local, duplicate_of: 'ss_000000000000' }));
        await secretPublishMaintenance(engine);
        expect(readSpool()[0]!.alias_stored).toBeUndefined();
        writeFileSync(file, JSON.stringify(local));
        await backupStore(engine, storage);
        // That backup held a row newer than the change to come (a transaction that began earlier, or another clock).
        const status = readBackupStatus();
        writeFileSync(backupStatusFile(), JSON.stringify({ ...status, last_success: { ...status.last_success, high_water: '2999-01-01T00:00:00.000Z' } }));
        expect(await backupDue(engine)).toBe(false);
        await secretPublishMaintenance(engine);
        expect(readSpool()[0]!.alias_stored).toBe(true);
        expect(await backupDue(engine)).toBe(true);
        await backupStore(engine, storage);
        await secretPublishMaintenance(engine);
        expect(await backupDue(engine)).toBe(false);
        writeFileSync(file, JSON.stringify(local));
        await secretPublishMaintenance(engine);
        expect(await places()).toEqual(older ? recorded : [{ entry_id: held.id, path: null, line: null }]);
      }

      rmSync(spoolDir(), { recursive: true });
      expect((await reveal(engine, inFile, 'test')).value).toBe(SAMPLE);
      expect((await previewRestore(engine, held.id)).files.files).toMatchObject([{ slug: SLUG, keep: null }]);
      // A sync on that host takes the file's marker into the page.
      expect((await importFromFile(engine, join(root, FILE), FILE, { noEmbed: true })).status).toBe('imported');
      expect(await body(engine)).toContain(inFile);
      expect(text(root)).toBe(redacted);
      const { id, files } = await restore(engine, inFile);
      expect(id).toBe(held.id);
      expect(files).toMatchObject({ restored: [{ slug: SLUG }], left: [] });
      expect(text(root)).toBe(PAGE);
      expect(await body(engine)).toContain(SAMPLE);
    }), 240_000);

    test('two pushes before the store takes the value write one marker, whatever rule found it', () => plain(async ({ engine, root }) => {
      const first = spoolOnce({ root, sourceId: null, rule: 'earlier_rule', value: SAMPLE });
      expect(spoolOnce({ root, sourceId: null, rule: 'github_token', value: SAMPLE })).toEqual(first);
      const { id } = await publishRedacted(engine, root);
      expect(text(root)).toContain(`<REDACTED:earlier_rule:${id}>`);
      expect(id).toBe(first.id);
      expect((await restore(engine, id)).files.left).toEqual([]);
      expect(text(root)).toBe(PAGE);
    }), 240_000);

    test('the command names the files, and says so when they are on another machine', () => plain(async ({ engine, root }) => {
      const { id } = await publishRedacted(engine, root);
      const lines: string[] = [], log = console.log;
      console.log = (line: string) => { lines.push(line); };
      try {
        await runSecrets(engine, ['restore', id]);
        expect(lines.join('\n')).toContain(`in 1 page(s) and 1 file(s):`);
        expect(lines.join('\n')).toContain(join(root, FILE));
        renameSync(root, `${root}-away`);
        lines.length = 0;
        await runSecrets(engine, ['restore', id]);
        const { hash } = await previewRestore(engine, id);
        await runSecrets(engine, ['restore', id, '--apply', '--expect', hash]);
      } finally { console.log = log; }
      expect(lines).toHaveLength(2);
      for (const line of lines) { expect(line).toContain('not on this machine'); expect(line).not.toContain(SAMPLE); }
      expect(existsSync(root)).toBe(false);
      expect(await body(engine)).toContain(SAMPLE);
    }), 240_000);

    test('the push scan accepts exactly the restored value, in both modes', () => plain(async ({ engine, root }) => {
      const { id } = await publishRedacted(engine, root);
      await restore(engine, id);
      const base = git(root, 'rev-parse', 'HEAD');
      const near = `${SAMPLE}Q7`;
      writeFileSync(join(root, 'notes/near.md'), `Token ${near} here.\n`);
      commitAll(root, `restore ${SAMPLE}`);
      const scan = scanRange(root, base, 'HEAD');
      expect(scan.findings.map(f => [f.path, f.pattern])).toEqual([['notes/near.md', 'github_token']]);
      expect(stagedScanPublishRefusal(root, base, 'HEAD')).toMatchObject({ code: 'publish_secret_found' });

      await withEnv({ GBRAIN_SECRETS_ON_PUSH: 'refuse' }, async () => {
        expect(() => publish(root)).toThrow(/notes\/near\.md/);
        git(root, 'reset', '-q', '--hard', base);
        writeFileSync(join(root, FILE), PAGE); commitAll(root, 'restore the note');
        expect(publish(root)).toBe('pushed');
      });
    }), 240_000);
  });
}
