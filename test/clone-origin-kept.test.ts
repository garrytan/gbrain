/**
 * A source added by URL keeps the clone it has (#13585). A Git rule that rewrites addresses must not make sync refuse a good
 * clone, a clone whose `origin` differs or is missing must survive `sources restore` with its unpushed commits, and what sync
 * prints must repair the clone instead of removing the source.
 *
 * Real Git, no network: only `git clone` goes through a wrapper, which clones a local bare repository. PGLite only, because
 * no SQL differs between the engines here.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { performSync } from '../src/commands/sync.ts';
import { runSources } from '../src/commands/sources.ts';
import { validateRepoState } from '../src/core/git-remote.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addSource, recloneIfMissing } from '../src/core/sources-ops.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

const REMOTE = 'https://github.com/example/notes';
const SSH = 'ssh://git@github.com/example/notes';
const realGit = Bun.which('git')!;
let engine: PGLiteEngine;
let work: string;
let clone: string;

const env = () => ({
  GBRAIN_HOME: join(work, 'home'), PATH: `${join(work, 'bin')}:${process.env.PATH ?? ''}`,
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(work, 'gitconfig'),
});
const git = (cwd: string, ...args: string[]) => execFileSync(realGit, ['-C', cwd, ...args], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
}).trim();
function commit(cwd: string, name: string, body: string): string {
  writeFileSync(join(cwd, name), `---\ntitle: ${name}\n---\n\n${body}\n`);
  git(cwd, 'add', name);
  git(cwd, '-c', 'user.name=Alice Example', '-c', 'user.email=alice@example.invalid', 'commit', '-qm', name);
  return git(cwd, 'rev-parse', 'HEAD');
}
const rewriteGithubTo = (base: string) => writeFileSync(join(work, 'gitconfig'), `[url "${base}"]\n\tinsteadOf = https://github.com/\n`);
const sync = () => withEnv(env(), () => performSync(engine, { sourceId: 'notes', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 } as never));
const refusal = async () => sync().then(() => { throw new Error('sync was not refused'); }, (e: Error) => e.message);
const slugs = async () => (await engine.executeRaw<{ slug: string }>(
  "SELECT slug FROM pages WHERE source_id='notes' AND deleted_at IS NULL ORDER BY slug")).map(row => row.slug);

/** `gbrain sources archive` then `gbrain sources restore`, with what restore prints. */
async function archiveAndRestore(): Promise<string> {
  const printed: string[] = [];
  const [log, error] = [console.log, console.error];
  console.log = console.error = (...args: unknown[]) => { printed.push(args.join(' ')); };
  try {
    await withEnv(env(), async () => { await runSources(engine, ['archive', 'notes']); printed.length = 0; await runSources(engine, ['restore', 'notes']); });
  } finally { console.log = log; console.error = error; }
  const [row] = await engine.executeRaw<{ archived: boolean }>("SELECT archived FROM sources WHERE id='notes'");
  expect(row.archived).toBe(false);
  return printed.join('\n');
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });

beforeEach(async () => {
  await resetPgliteState(engine);
  if (work) rmSync(work, { recursive: true, force: true });
  work = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-origin-kept-')));
  const [seed, bare, bin] = ['seed', 'remote.git', 'bin'].map(name => join(work, name));
  for (const dir of [seed, bin, join(work, 'home')]) mkdirSync(dir);
  writeFileSync(join(work, 'gitconfig'), '');
  git(seed, 'init', '-q', '-b', 'main');
  commit(seed, 'garden.md', 'Plant the beans in May.');
  git(work, 'clone', '-q', '--bare', seed, bare);
  writeFileSync(join(bin, 'git'), `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = clone ]; then
    for dest in "$@"; do :; done
    '${realGit}' clone -q '${bare}' "$dest" && exec '${realGit}' -C "$dest" remote set-url origin '${REMOTE}'
    exit 1
  fi
done
exec '${realGit}' "$@"
`);
  chmodSync(join(bin, 'git'), 0o755);
  clone = (await withEnv(env(), () => addSource(engine, { id: 'notes', remoteUrl: REMOTE }))).local_path!;
  expect(clone.startsWith(join(work, 'home'))).toBe(true);
});
afterAll(() => { rmSync(work, { recursive: true, force: true }); });

describe('a Git rule that rewrites addresses', () => {
  for (const [what, base] of [['SSH', 'ssh://git@github.com/'], ['an account in the address', 'https://alice-example@github.com/']]) {
    test(`${what}: the clone is good and sync runs`, async () => {
      rewriteGithubTo(base);
      expect(await withEnv(env(), async () => validateRepoState(clone, REMOTE))).toBe('healthy');
      expect((await sync()).status).toBe('first_sync');
      expect(await slugs()).toEqual(['garden']);
    });
  }

  test('a clone of another repository is still refused under the rule', async () => {
    rewriteGithubTo('ssh://git@github.com/');
    git(clone, 'remote', 'set-url', 'origin', 'https://github.com/example/other');
    expect(await withEnv(env(), async () => validateRepoState(clone, REMOTE))).toBe('url-drift');
    expect(await refusal()).toContain('remote set-url origin');
  });

  test('a source registered under the address a rule rewrites to stays good', async () => {
    rewriteGithubTo('https://github.example/');
    expect(await withEnv(env(), async () => validateRepoState(clone, 'https://github.example/example/notes'))).toBe('healthy');
  });
});

/** Runs the one command in a refusal that repairs the clone, exactly as printed. */
function runPrinted(message: string, start: string): void {
  const line = message.split('\n').map(text => text.trim()).find(text => text.startsWith('git -C ') && text.includes(start));
  if (!line) throw new Error(`no "${start}" command in: ${message}`);
  execFileSync('/bin/sh', ['-c', line], { stdio: 'ignore' });
}

const broken: [string, string, () => void][] = [
  ['points somewhere else', 'remote set-url origin', () => { git(clone, 'remote', 'set-url', 'origin', SSH); }],
  ['is missing', 'remote add origin', () => { git(clone, 'remote', 'remove', 'origin'); }],
];
for (const [what, repair, breakIt] of broken) {
  describe(`origin ${what}`, () => {
    test('sync refuses, and moving the clone away gets a new one', async () => {
      breakIt();
      expect(await refusal()).toContain('move that folder somewhere else');
      renameSync(clone, join(work, 'kept'));
      expect((await sync()).status).toBe('first_sync');
      expect(git(clone, 'remote', 'get-url', 'origin')).toBe(REMOTE);
    });

    test('sync refuses, and the command it prints repairs the clone', async () => {
      breakIt();
      const message = await refusal();
      expect(message).not.toMatch(/rebase-clone|sources remove|--confirm-destructive/);
      runPrinted(message, repair);
      expect((await sync()).status).toBe('first_sync');
      expect(await slugs()).toEqual(['garden']);
    });

    test('archive and restore keep the clone with its unpushed commit, edit and stash', async () => {
      writeFileSync(join(clone, 'garden.md'), 'stashed text');
      git(clone, '-c', 'user.name=Alice Example', '-c', 'user.email=alice@example.invalid', 'stash');
      const unpushed = commit(clone, 'harvest.md', 'Pick the beans in August.');
      writeFileSync(join(clone, 'draft.md'), 'not committed');
      breakIt();
      const printed = await archiveAndRestore();
      expect(git(clone, 'rev-parse', 'HEAD')).toBe(unpushed);
      expect(git(clone, 'stash', 'list')).toContain('stash@{0}');
      expect(existsSync(join(clone, 'draft.md'))).toBe(true);
      expect(readdirSync(dirname(clone)).filter(name => name.includes(basename(clone)))).toEqual([basename(clone)]);
      expect(printed).toContain(repair);
      expect(printed).not.toMatch(/re-cloned|clone is missing|remove \+ re-add/);
    });
  });
}

for (const enclosed of [false, true]) {
  test(`a clone whose Git data cannot be read is kept${enclosed ? ', and no command names the repository around it' : ''}`, async () => {
    if (enclosed) {
      git(work, 'init', '-q', '-b', 'main');
      git(work, 'remote', 'add', 'origin', 'https://github.com/example/dotfiles');
    }
    writeFileSync(join(clone, 'draft.md'), 'not committed');
    writeFileSync(join(clone, '.git', 'HEAD'), 'garbage\n');
    const message = await refusal();
    expect(message).toContain("Git can't read the clone");
    expect(message).not.toMatch(/sources remove|--confirm-destructive|remote (set-url|add)/);
    const reclone = withEnv(env(), () => recloneIfMissing(engine, 'notes'));
    await expect(reclone).rejects.toMatchObject({ code: 'clone_kept' });
    expect(existsSync(join(clone, 'draft.md'))).toBe(true);
  });
}

test('a clone folder that is gone is cloned again by sync and by restore', async () => {
  rmSync(clone, { recursive: true, force: true });
  expect((await sync()).status).toBe('first_sync');
  expect(await slugs()).toEqual(['garden']);
  rmSync(clone, { recursive: true, force: true });
  expect(await archiveAndRestore()).toContain('re-cloned from remote_url');
  expect(git(clone, 'remote', 'get-url', 'origin')).toBe(REMOTE);
});
