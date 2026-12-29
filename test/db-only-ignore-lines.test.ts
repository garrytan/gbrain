/**
 * `storage.db_only` in `gbrain.yml` and the repository's `.gitignore`: sync writes the line of a declared directory, whether
 * the source's own file or the one at the Git root declares it and however the directory is spelled.
 * Classic sources only: a managed worktree skips this step.
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { manageGitignoreAtGitRoot } from '../src/commands/sync/gitignore.ts';
import { isDbOnly, isDbTracked, StorageConfigError, storageConfigFromYaml } from '../src/core/storage-config.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const root = mkdtempSync(join(tmpdir(), 'gbrain-db-only-git-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A repository whose source is `folder` ('' = its root), with `entry` declared db_only and never committed. */
function repoWith(name: string, folder: string, entry = 'meetings/'): string {
  const repo = join(root, name);
  const src = join(repo, folder);
  for (const dir of ['meetings', 'people']) mkdirSync(join(src, dir), { recursive: true });
  writeFileSync(join(src, 'gbrain.yml'), `storage:\n  db_only:\n    - ${entry}\n`);
  writeFileSync(join(src, 'people', 'alice-example.md'), '---\ntitle: Alice Example\n---\nSynthetic note.\n');
  writeFileSync(join(src, 'meetings', 'kickoff.md'), '---\ntitle: Kickoff\n---\nSynthetic meeting, database only.\n');
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 'example@example.invalid'); git('config', 'user.name', 'Example');
  git('add', join(src, 'gbrain.yml'), join(src, 'people')); git('commit', '-qm', 'init');
  return repo;
}
const ignored = (repo: string, path: string) => spawnSync('git', ['-C', repo, 'check-ignore', '-q', path]).status === 0;
const gitignoreOf = (repo: string) => existsSync(join(repo, '.gitignore')) ? readFileSync(join(repo, '.gitignore'), 'utf8') : '';

/** Classic brain: one sync, then the push the hooks start, to a local bare remote. Returns the files on the remote. */
async function syncThenPush(name: string, folder: string, entry: string, initArgs: string[]): Promise<string[]> {
  const repo = repoWith(name, folder, entry);
  const remote = join(root, `${name}-remote.git`);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', remote]);
  execFileSync('git', ['-C', repo, 'push', '-q', 'origin', 'main'], { stdio: 'ignore' });
  const home = join(root, `${name}-home`);
  mkdirSync(home);
  // The file transport is off by default for push (SSRF guard); the local bare remote needs it on.
  const env = { OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' };
  const step = async (args: string[]) => {
    const r = await runCli(args, { home, env, timeoutMs: 150_000 });
    expect({ args, code: r.exitCode, stderr: r.exitCode === 0 ? '' : r.stderr.slice(-600) }).toMatchObject({ code: 0 });
  };
  await step(['init', ...initArgs, '--db-only', '--no-embedding']);
  await step(['sources', 'add', 'notes', '--path', join(repo, folder)]);
  await step(['sync', '--source', 'notes', '--no-pull']);
  // The flag stands in for the origin that `gbrain bootstrap` records.
  await step(['sources', 'push', '--path', repo, '--allow-unverified-remote']);
  // Ignored from now on takes nothing out of the brain: a full sync keeps the page the first sync imported.
  await step(['sync', '--source', 'notes', '--no-pull', '--full']);
  await step(['get', 'meetings/kickoff', '--source', 'notes']);
  return execFileSync('git', ['-C', remote, 'ls-tree', '-r', '--name-only', 'main'], { encoding: 'utf8' }).trim().split('\n');
}

describe('after gbrain sync, gbrain sources push keeps a db_only folder out of the remote', () => {
  for (const backend of testBackends()) for (const [shape, folder, entry] of [['below', 'brain', 'meetings/'], ['dotted', '', './meetings']] as const) {
    test(`${folder ? 'source in brain/' : 'source at the Git root'}, declared as ${entry} (${backend})`, async () => {
      const pg = backend === 'postgres' ? await isolatedPersistencePostgres(requirePostgresTestDatabase()) : null; // a database of its own, dropped at the end
      try {
        const files = await syncThenPush(`${backend}-${shape}`, folder, entry, pg ? ['--url', pg.databaseUrl, '--non-interactive'] : ['--pglite']);
        const at = (path: string) => (folder ? `${folder}/${path}` : path);
        expect(files).toContain(at('people/alice-example.md'));
        expect(files).not.toContain(at('meetings/kickoff.md'));
      } finally { await pg?.close(); }
    }, 400_000);
  }
});

describe('the .gitignore line of a source below the Git root', () => {
  test('its own gbrain.yml is read, and the line goes in the root .gitignore, once', () => {
    const repo = repoWith('mono', 'brain');
    manageGitignoreAtGitRoot(join(repo, 'brain'), 'pglite');
    expect([ignored(repo, 'brain/meetings/kickoff.md'), ignored(repo, 'brain/people/alice-example.md')]).toEqual([true, false]);
    expect(existsSync(join(repo, 'brain', '.gitignore'))).toBe(false);
    const once = gitignoreOf(repo);
    manageGitignoreAtGitRoot(join(repo, 'brain'), 'pglite');
    expect(gitignoreOf(repo)).toBe(once);
  });

  test('a gbrain.yml at the Git root still counts', () => {
    const repo = repoWith('root-config', 'brain');
    writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - brain/contracts/\n');
    mkdirSync(join(repo, 'brain', 'contracts'));
    writeFileSync(join(repo, 'brain', 'contracts', 'lease.md'), 'Synthetic lease, database only.\n');
    manageGitignoreAtGitRoot(join(repo, 'brain'), 'pglite');
    expect([ignored(repo, 'brain/contracts/lease.md'), ignored(repo, 'brain/meetings/kickoff.md')]).toEqual([true, true]);
  });

  test('a folder that the gbrain.yml at the Git root names is not one of the source with the same name', () => {
    const repo = repoWith('same-name', 'brain');
    writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - media/\n');
    for (const dir of ['media', 'brain/media']) { mkdirSync(join(repo, dir)); writeFileSync(join(repo, dir, 'note.md'), 'Synthetic note.\n'); }
    manageGitignoreAtGitRoot(join(repo, 'brain'), 'pglite');
    expect([ignored(repo, 'media/note.md'), ignored(repo, 'brain/media/note.md'), ignored(repo, 'brain/meetings/kickoff.md')]).toEqual([true, false, true]);
  });

  test('a comment that begins like the folder on disk is not its rule', () => {
    const repo = repoWith('comment', '');
    mkdirSync(join(repo, '#meetings'));
    writeFileSync(join(repo, '#meetings', 'note.md'), 'Synthetic note.\n');
    writeFileSync(join(repo, '.gitignore'), '#meetings/\n');
    manageGitignoreAtGitRoot(repo, 'pglite');
    expect(ignored(repo, '#meetings/note.md')).toBe(true);
  });

  test('an invalid gbrain.yml in one place does not hide the other', () => {
    const repo = repoWith('one-broken', 'brain');
    writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_tracked:\n    - docs/\n  db_only:\n    - docs/\n');
    manageGitignoreAtGitRoot(join(repo, 'brain'), 'pglite');
    expect(ignored(repo, 'brain/meetings/kickoff.md')).toBe(true);
  });

  test('a configured collector that writes into the folder is named, because sync no longer sees its files', async () => {
    const repo = repoWith('collector', 'brain');
    const said = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // recipes/meeting-sync.md writes to meetings/; its token makes it a configured collector.
      await withEnv({ CIRCLEBACK_TOKEN: 'example' }, async () => manageGitignoreAtGitRoot(join(repo, 'brain'), 'pglite'));
      expect(said.mock.calls.flat().join('\n')).toContain("collector 'meeting-sync' writes to 'meetings/'");
    } finally { said.mockRestore(); }
  });
});

describe('a gbrain.yml folder written with a leading ./ or /', () => {
  const read = (yaml: string) => storageConfigFromYaml(yaml, 'gbrain.yml')!;

  test('names the same folder as without it', () => {
    const cfg = read('storage:\n  db_tracked:\n    - ./people/\n  db_only:\n    - /meetings/\n    - ./drafts\n');
    expect([cfg.db_tracked, cfg.db_only]).toEqual([['people/'], ['meetings/', 'drafts/']]);
    expect([isDbOnly('meetings/kickoff', cfg), isDbOnly('drafts/idea', cfg), isDbTracked('people/alice-example', cfg)]).toEqual([true, true, true]);
  });

  test('is refused in both tiers under two spellings, as the same spelling twice is', () => {
    expect(() => read('storage:\n  db_tracked:\n    - people/\n  db_only:\n    - ./people\n')).toThrow(StorageConfigError);
  });

  test('names the same folder when it asks for all that is in it, and keeps those files out of Git', () => {
    for (const [i, entry] of ['meetings/*', 'meetings/**', 'meetings/**/'].entries()) {
      expect(read(`storage:\n  db_only:\n    - ${entry}\n`).db_only).toEqual(['meetings/']);
      const repo = repoWith(`stars-${i}`, '', entry);
      manageGitignoreAtGitRoot(repo, 'pglite');
      expect([ignored(repo, 'meetings/kickoff.md'), ignored(repo, 'people/alice-example.md')]).toEqual([true, false]);
    }
  });

  test('declares nothing when no folder name is left, or when it leaves the source', () => {
    for (const entry of ['./', '/', '.', '../shared/', 'a/../../b/']) expect(read(`storage:\n  db_only:\n    - ${entry}\n    - .private/\n`).db_only).toEqual(['.private/']);
  });
});

test('a source folder with characters Git reads as a pattern gets a line that means that folder', () => {
  const repo = repoWith('odd', '[brain]');
  manageGitignoreAtGitRoot(join(repo, '[brain]'), 'pglite');
  expect([ignored(repo, '[brain]/meetings/kickoff.md'), ignored(repo, '[brain]/people/alice-example.md')]).toEqual([true, false]);
});

test('control: a source at the Git root with the documented spelling is unchanged', () => {
  const repo = repoWith('flat', '');
  manageGitignoreAtGitRoot(repo, 'pglite');
  expect(gitignoreOf(repo).split('\n')).toContain('/meetings/');
  expect(ignored(repo, 'meetings/kickoff.md')).toBe(true);
  expect(storageConfigFromYaml('storage:\n  db_only:\n    - meetings/\n', 'gbrain.yml')!.db_only).toEqual(['meetings/']);
});
