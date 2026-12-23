/**
 * #13299: a publish redaction writes its marker into the page and the page's file. `gbrain secrets restore` put the
 * original back in the page only, so a managed brain refused every later write to it, importing the file brought the
 * marker back, and a push refused any commit that held the restored value. Real repositories with a bare remote and
 * tokens built at runtime; PGLite, and Postgres when DATABASE_URL is set.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSecrets } from '../src/commands/secrets.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { commitAndPush } from '../src/core/git/commit-push.ts';
import { scanRange, stagedScanPublishRefusal } from '../src/core/git/range-secret-scan.ts';
import { settlePublishRedactions } from '../src/core/git/redact-finish.ts';
import { importFromFile } from '../src/core/import-file.ts';
import { operationsByName } from '../src/core/operations.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { applyRestore, previewRestore } from '../src/core/secret-store/restore.ts';
import { spoolOnce } from '../src/core/secret-store/spool.ts';
import { seal } from '../src/core/secret-store/store.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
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
