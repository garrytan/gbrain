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
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
let seed: string;
let bare: string;

const env = () => ({
  GBRAIN_HOME: join(work, 'home'), PATH: `${join(work, 'bin')}:${process.env.PATH ?? ''}`,
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(work, 'gitconfig'), GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1',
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
const sync = (opts: Record<string, unknown> = {}) => withEnv(env(), () => performSync(engine, { sourceId: 'notes', noPull: true, noEmbed: true, noExtract: true, concurrency: 1, ...opts } as never));
const refusal = async (opts: Record<string, unknown> = {}) => sync(opts).then(() => { throw new Error('sync was not refused'); }, (e: Error) => e.message);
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
  const bin = join(work, 'bin');
  [seed, bare] = [join(work, 'seed'), join(work, 'remote.git')];
  for (const dir of [seed, bin, join(work, 'home')]) mkdirSync(dir);
  writeFileSync(join(work, 'gitconfig'), '');
  git(seed, 'init', '-q', '-b', 'main');
  commit(seed, 'garden.md', 'Plant the beans in May.');
  git(work, 'clone', '-q', '--bare', seed, bare);
  writeFileSync(join(bin, 'git'), `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = fetch ]; then exec '${realGit}' -c protocol.file.allow=always -c 'url.${bare}.insteadOf=${REMOTE}' "$@"; fi
  if [ "$arg" = clone ]; then
    [ ! -x '${work}/during-clone' ] || '${work}/during-clone'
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

  for (const [what, base] of [
    ['another repository', 'ssh://git@github.com/mirror/'], ['plain http', 'http://github.com/'], ['an internal address', 'https://127.0.0.1/'],
    ['another https host', 'https://gitlab.example/'], ['another SSH host', 'ssh://git@gitlab.example/'], ['another SSH host in the short form', 'git@gitlab.example:'],
    ['a host that only starts with the same name', 'git@github.com-work.example:'],
  ]) {
    test(`a rule that leads to ${what} is refused, and the message names the rule`, async () => {
      rewriteGithubTo(base);
      const message = await refusal();
      expect(message).toContain('insteadOf rule');
      expect(message).not.toMatch(/sources remove|remote (set-url|add)/);
    });
  }

  for (const base of ['git@github.com:', 'git@github-work:', 'git@github.com-work:', 'git@GitHub.com:', 'ssh://git@ssh.github.com:443/']) {
    test(`a rule that leads to ${base} is accepted`, async () => {
      rewriteGithubTo(base);
      expect(await withEnv(env(), async () => validateRepoState(clone, REMOTE))).toBe('healthy');
    });
  }

  test('a source registered under the address a rule rewrites to stays good', async () => {
    rewriteGithubTo('https://github.example/');
    expect(await withEnv(env(), async () => validateRepoState(clone, 'https://github.example/example/notes'))).toBe('healthy');
  });
});

/** Runs the commands a refusal prints on lines of their own, exactly as printed. */
async function runPrinted(message: string): Promise<void> {
  const lines = message.split('\n').filter(text => text.startsWith('  git -C '));
  expect(lines.length).toBeGreaterThan(0);
  await withEnv(env(), async () => { execFileSync('/bin/sh', ['-ec', lines.join('\n')], { stdio: 'ignore', env: process.env }); });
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
      expect(message).toContain(repair);
      await runPrinted(message);
      commit(seed, 'orchard.md', 'Prune the apple trees in March.');
      git(seed, 'push', '-q', bare, 'main');
      expect((await sync({ noPull: false })).status).toBe('first_sync');
      expect(await slugs()).toEqual(['garden', 'orchard']);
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

describe('a folder that is replaced', () => {
  const kept = () => readdirSync(dirname(clone)).filter(name => name.startsWith(`${basename(clone)}.old-`)).map(name => join(dirname(clone), name));

  test('files left in a folder without .git are kept beside the new clone', async () => {
    rmSync(join(clone, '.git'), { recursive: true });
    writeFileSync(join(clone, 'garden.md'), 'edited here only');
    expect(await withEnv(env(), () => recloneIfMissing(engine, 'notes'))).toBe(true);
    expect(git(clone, 'status', '--porcelain')).toBe('');
    expect(kept().map(dir => readFileSync(join(dir, 'garden.md'), 'utf8'))).toEqual(['edited here only']);
  });

  test('an empty folder leaves nothing behind', async () => {
    rmSync(clone, { recursive: true });
    mkdirSync(clone);
    expect(await withEnv(env(), () => recloneIfMissing(engine, 'notes'))).toBe(true);
    expect(kept()).toEqual([]);
  });

  test('a clone whose .git is behind an offline link is not replaced', async () => {
    renameSync(join(clone, '.git'), join(work, 'volume'));
    symlinkSync(join(work, 'volume'), join(clone, '.git'));
    expect(await withEnv(env(), async () => validateRepoState(clone, REMOTE))).toBe('healthy');
    renameSync(join(work, 'volume'), join(work, 'offline'));
    writeFileSync(join(clone, 'draft.md'), 'not committed');
    await expect(withEnv(env(), () => recloneIfMissing(engine, 'notes'))).rejects.toMatchObject({ code: 'clone_kept' });
    expect(readFileSync(join(clone, 'draft.md'), 'utf8')).toBe('not committed');
  });

  test('a clone put back while a new one downloads stays', async () => {
    const unpushed = commit(clone, 'harvest.md', 'Pick the beans in August.');
    renameSync(clone, join(work, 'backup'));
    writeFileSync(join(work, 'during-clone'), `#!/bin/sh\nmv '${join(work, 'backup')}' '${clone}'\n`);
    chmodSync(join(work, 'during-clone'), 0o755);
    expect(await withEnv(env(), () => recloneIfMissing(engine, 'notes'))).toBe(false);
    expect(git(clone, 'rev-parse', 'HEAD')).toBe(unpushed);
    expect(readdirSync(dirname(clone)).filter(name => name.includes(basename(clone)))).toEqual([basename(clone)]);
  });

  test('sync --dry-run replaces nothing', async () => {
    rmSync(clone, { recursive: true });
    writeFileSync(clone, 'a file in its place');
    expect(await refusal({ dryRun: true })).toContain('nothing to preview');
    expect(readFileSync(clone, 'utf8')).toBe('a file in its place');
  });
});

test('a clone folder that is gone is cloned again by sync and by restore', async () => {
  rmSync(clone, { recursive: true, force: true });
  expect((await sync()).status).toBe('first_sync');
  expect(await slugs()).toEqual(['garden']);
  rmSync(clone, { recursive: true, force: true });
  expect(await archiveAndRestore()).toContain('re-cloned from remote_url');
  expect(git(clone, 'remote', 'get-url', 'origin')).toBe(REMOTE);
});
