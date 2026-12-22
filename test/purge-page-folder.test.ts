/**
 * A page purge says what is left of the page in its folder and in Git, never that all is gone, and `--status` changes nothing it does not announce.
 *
 * 1. Protects: (a) every page purge answers `page_deleted`, `text_elsewhere: incomplete` and exit 19, with the text in the file,
 *    staged in Git and in the last commit each found or named as unread: for a folder inside a repository, a source under
 *    `sync.repo_path` and a page without a recorded file. (b) The printed Git commands clear exactly that and nothing else the
 *    user has changed. (c) A folder Git cannot read is said to be unread, with the reason and without a command that fails.
 *    (d) `--status --continue` deletes no attached file, so one another page has attached since stays, and with `--dry-run`
 *    it changes nothing.
 * 2. Fails when: an answer says or implies the text is gone, a copy is not named, or a status call deletes or writes.
 * 3. PGLite, and PostgreSQL when DATABASE_URL is set (test/postgres-unit-arms.txt), with the real command line.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tableDigests } from './helpers/purge-snapshots.ts';
import { cliBrain, NOTES, notePage, type Cli, type CliBrain, type Ran } from './helpers/purge-cli-brain.ts';
import { startServeHttp } from './helpers/serve-http.ts';
import { testBackends } from './helpers/test-backends.ts';

const SLUG = 'notes/gone', WORD = 'GONETEXT';
const purge = (cli: Cli) => { const seen = cli(['delete', SLUG, '--purge', '--dry-run', ...NOTES, '--json']).answer, done = cli(['delete', SLUG, '--purge', '--expected-revision', String(seen.expected_revision), ...NOTES, '--json']); return { id: String(done.answer.request_id), ...done }; };
const status = (cli: Cli, id: string, more: string[] = [], env?: Record<string, string>) => cli(['forget', '--purge', '--status', '--request-id', id, ...more, '--json'], env);
const said = (r: Ran) => ({ exit: r.exit, completion: r.answer.completion, elsewhere: r.answer.text_elsewhere, deleted: r.answer.page_deleted, reason: r.answer.incomplete_reason });
const left = (reason: string) => ({ exit: 19, completion: 'incomplete', elsewhere: 'incomplete', deleted: true, reason });
const CLEAN = left('text_removal_not_supported');
/** Runs the commands the answer prints, as a user pastes them. */
function runPrinted(brain: CliBrain, answer: Record<string, any>): void {
  const line = (answer.next as string[]).find(step => step.includes('To do it, run: '))!, command = line.slice(line.indexOf('To do it, run: ') + 'To do it, run: '.length);
  const ran = spawnSync('bash', ['-c', command], { env: { ...brain.env }, encoding: 'utf8' });
  expect({ command, exit: ran.status, err: ran.stderr }).toEqual({ command, exit: 0, err: '' });
}
/** A PATH with everything but Git. */
function pathWithoutGit(brain: CliBrain): Record<string, string> {
  const bin = join(brain.home, 'bin');
  mkdirSync(bin);
  for (const dir of ['/usr/bin', '/bin']) for (const name of readdirSync(dir)) if (!name.startsWith('git') && !existsSync(join(bin, name))) symlinkSync(join(dir, name), join(bin, name));
  return { PATH: bin };
}

for (const kind of testBackends()) {
  describe(`what a page purge leaves in the page folder (${kind})`, () => {
    const run = (name: string, layout: 'own' | 'subfolder' | 'shared', fn: (brain: CliBrain) => Promise<void>) => test(name, async () => { const brain = await cliBrain(kind, layout); try { await fn(brain); } finally { await brain.close(); } }, 600_000);

    for (const layout of ['own', 'subfolder', 'shared'] as const) run(`${layout} folder: the last commit is named, the printed command clears it and leaves the user's other change alone`, layout, async brain => {
      brain.put(SLUG, `${WORD} words.`);
      if (!brain.exists(`${SLUG}.md`)) { mkdirSync(join(brain.folder, 'notes'), { recursive: true }); writeFileSync(join(brain.folder, `${SLUG}.md`), notePage(SLUG, `${WORD} words.`)); }
      writeFileSync(join(brain.repo, 'mine.txt'), 'one');
      brain.commitAll();
      writeFileSync(join(brain.repo, 'mine.txt'), 'two');
      brain.git('add', 'mine.txt');
      const done = purge(brain.cli);
      expect(done.answer.last_commit).toEqual([SLUG]);
      expect(done.answer.message.startsWith('The page is deleted from the database.')).toBe(true);
      expect(done.answer.message).toContain(`${SLUG}.md`);
      if (brain.exists(`${SLUG}.md`)) { expect(said(done).reason).toBe('page_file_present'); spawnSync('rm', [join(brain.folder, `${SLUG}.md`)]); }
      else expect(said(done)).toEqual(left('last_commit_not_updated'));
      runPrinted(brain, done.answer);
      expect({ text: brain.inLastCommit(WORD), mine: brain.git('diff', '--cached', '--name-only').stdout.trim(), ...said(status(brain.cli, done.id)) }).toEqual({ text: false, mine: 'mine.txt', ...CLEAN });
    });

    run('a page without a recorded file: the file named after it is looked at', 'own', async brain => {
      brain.put(SLUG, `${WORD} words.`);
      brain.commitAll();
      await brain.open(async engine => { await engine.executeRaw('UPDATE pages SET source_path=NULL WHERE slug=$1', [SLUG]); await engine.executeRaw('UPDATE page_versions SET source_path=NULL'); });
      expect(purge(brain.cli).answer.last_commit).toEqual([SLUG]);
    });

    // In the subfolder layout the page folder is `brain`, and the file lies in a folder of that name inside it.
    for (const [layout, at] of [['own', 'notes/captured.md'], ['subfolder', 'brain/captured.md']] as const) run(`a page known only by the address of its file: that file is looked at (${layout} folder)`, layout, async brain => {
      brain.put(SLUG, `${WORD} words.`);
      mkdirSync(join(brain.folder, dirname(at)), { recursive: true });
      renameSync(join(brain.folder, `${SLUG}.md`), join(brain.folder, at));
      brain.commitAll();
      await brain.open(async engine => { await engine.executeRaw('UPDATE pages SET source_path=NULL, source_uri=$2 WHERE slug=$1', [SLUG, `file://${join(brain.folder, at)}`]); await engine.executeRaw('UPDATE page_versions SET source_path=NULL'); });
      const done = purge(brain.cli);
      expect({ last: done.answer.last_commit, inGit: brain.inLastCommit(WORD) }).toEqual({ last: [SLUG], inGit: true });
      expect(done.answer.message).toContain(at);
    });

    run('text that is only staged is named, and the printed command takes it out before the next commit', 'own', async brain => {
      brain.put(SLUG, `${WORD} words.`);
      brain.git('reset', '-q');
      brain.git('add', `${SLUG}.md`);
      const done = purge(brain.cli);
      expect({ staged: done.answer.staged, ...said(done) }).toEqual({ staged: [SLUG], ...left('last_commit_not_updated') });
      runPrinted(brain, done.answer);
      brain.git('commit', '-q', '--allow-empty', '-m', 'mine');
      expect({ text: brain.inLastCommit(WORD), ...said(status(brain.cli, done.id)) }).toEqual({ text: false, ...CLEAN });
    });

    run('a folder Git cannot read is unread, not clean: Git missing, and a damaged repository', 'own', async brain => {
      brain.put(SLUG, `${WORD} words.`);
      brain.commitAll();
      const done = purge(brain.cli), noGit = status(brain.cli, done.id, [], pathWithoutGit(brain)), objects = join(brain.repo, '.git', 'objects');
      renameSync(objects, `${objects}.away`);
      const damaged = status(brain.cli, done.id);
      renameSync(`${objects}.away`, objects);
      expect(noGit.answer.not_checked[0]).toContain('Git is not installed here');
      expect(damaged.answer.not_checked.join()).toContain('Git cannot read');
      for (const r of [noGit, damaged]) {
        expect(said(r)).toEqual(left('page_folder_not_checked'));
        expect(JSON.stringify(r.answer.next)).not.toContain('git -C');
      }
      expect(said(status(brain.cli, done.id))).toEqual(left('last_commit_not_updated'));
    });

    run('--status --continue deletes no attached file, --dry-run changes nothing, with and without a server', 'own', async brain => {
      brain.put(SLUG, `${WORD} words.`);
      brain.commitAll();
      const storage = join(brain.home, 'storage'), object = join(storage, SLUG, 'plan.pdf'), upload = join(brain.home, 'plan.pdf'), config = JSON.parse(readFileSync(brain.configPath, 'utf8')) as Record<string, unknown>;
      const withStorage = (on: boolean) => writeFileSync(brain.configPath, JSON.stringify({ ...config, ...(on ? { storage: { backend: 'local', bucket: 'files', localPath: storage } } : {}) }));
      const attach = () => brain.cli(['files', 'upload', upload, '--page', SLUG, ...NOTES]);
      writeFileSync(upload, 'attached bytes');
      mkdirSync(storage);
      withStorage(true);
      expect(attach().exit).toBe(0);
      withStorage(false);
      // The purge cannot reach the storage, so the object stays and is named.
      const done = purge(brain.cli);
      withStorage(true);
      expect(done.answer.message).toContain(`${SLUG}/plan.pdf`);
      // A server's first start registers itself; only what the commands do is compared.
      await (await startServeHttp({ cwd: brain.home, env: brain.env })).stop();
      const everything = () => brain.open(engine => tableDigests(engine)), before = { rows: await everything(), storage: readFileSync(object, 'utf8'), git: brain.git('status', '--porcelain').stdout };
      for (const server of [false, true]) {
        const serve = server ? await startServeHttp({ cwd: brain.home, env: brain.env }) : null;
        try { expect({ server, ...status(brain.cli, done.id, ['--continue', '--dry-run']).answer }).toMatchObject({ server, dry_run: true, would_continue: true, page_deleted: true, exit_code: 19 }); } finally { await serve?.stop(); }
        expect({ rows: await everything(), storage: readFileSync(object, 'utf8'), git: brain.git('status', '--porcelain').stdout }).toEqual(before);
      }
      brain.commitAll();
      expect(brain.put(SLUG, 'A new page of that name.').exit).toBe(0);
      expect(attach().exit).toBe(0);
      const again = status(brain.cli, done.id, ['--continue']);
      expect({ object: existsSync(object), named: String(again.answer.message).includes('plan.pdf'), exit: again.exit }).toEqual({ object: true, named: false, exit: 19 });
    });
  });
}
