/**
 * Unhardening a source that has no checkout path (a connector or database-only source) must not touch the repository
 * the command happens to run in. `gbrain sources remove <id>` and `gbrain sources unharden <id>` pass the source's
 * local_path to the durability teardown; with no path it was '' and every git step ran in the process's working
 * directory, so standing in another source's hardened checkout removed that checkout's post-commit hook and its
 * credential wiring.
 *
 * Classic (unmanaged) brain, a real git checkout hardened with a stand-in token (the pull and the push probe are
 * skipped: no network), and a crontab stand-in on PATH that keeps the table in a file.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { hardenBrainRepo, unhardenBrainRepo } from '../src/core/brain-repo-durability.ts';
import { runSources } from '../src/commands/sources.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let root: string;
let env: Record<string, string>;

const GIT_IDENTITY = { GIT_AUTHOR_NAME: 'lab', GIT_AUTHOR_EMAIL: 'lab@example.invalid', GIT_COMMITTER_NAME: 'lab', GIT_COMMITTER_EMAIL: 'lab@example.invalid' };
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', env: { ...process.env, ...GIT_IDENTITY } });
const localConfig = (repo: string, key: string) => {
  try { return git(repo, 'config', '--local', '--get', key).trim(); } catch { return ''; }
};

/** What `gbrain sources harden` left in a checkout: the post-commit hook, the credential wiring, the cron line. */
function durability(repo: string, id: string) {
  const tab = existsSync(env.CRONTAB_FILE) ? readFileSync(env.CRONTAB_FILE, 'utf8') : '';
  return {
    hook: existsSync(join(repo, '.git', 'hooks', 'post-commit')),
    credentialHelper: localConfig(repo, 'credential.helper') !== '',
    managedCredential: localConfig(repo, 'gbrain.durability.managedcredential'),
    cron: tab.split('\n').some(line => line.endsWith(`# com.gbrain.brain-pull.${id}`)),
  };
}

/** runSources ends a refused command with process.exit; turn that into a throw so a refusal fails the test. */
async function sources(args: string[]): Promise<void> {
  const exit = process.exit;
  process.exit = ((code?: number) => { throw new Error(`gbrain sources ${args.join(' ')} exited ${code}`); }) as typeof process.exit;
  try { await runSources(engine, args); } finally { process.exit = exit; }
}

/** Run `fn` with the process inside `dir`, as a user running gbrain from that checkout. */
async function inDir(dir: string, fn: () => Promise<void>): Promise<void> {
  const cwd = process.cwd();
  process.chdir(dir);
  try { await fn(); } finally { process.chdir(cwd); }
}

/** A hardened checkout at `<root>/<id>` registered as source `id`, and a source `pathless` with no checkout. */
async function setup(id: string): Promise<string> {
  const repo = join(root, id);
  const origin = join(root, `${id}.git`);
  mkdirSync(join(repo, 'notes'), { recursive: true });
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'init', '-q', '-b', 'main', repo);
  git(repo, 'remote', 'add', 'origin', origin);
  writeFileSync(join(repo, 'notes', 'one.md'), '---\ntype: note\ntitle: One\n---\n\nA note.\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'push', '-q', 'origin', 'main');
  await engine.executeRaw(`INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, '{}'::jsonb)`, [id, repo]);
  const report = await hardenBrainRepo({ repoPath: repo, sourceId: id, pat: 'gbrain-test-token-not-a-real-credential', installCron: true, verify: false });
  for (const step of ['hook', 'credential', 'cron']) expect(report.steps.find(s => s.step === step)?.status).toBe('fixed');
  expect(durability(repo, id)).toEqual({ hook: true, credentialHelper: true, managedCredential: 'true', cron: true });
  await engine.executeRaw(`INSERT INTO sources (id, name, local_path, config) VALUES ('pathless', 'pathless', NULL, '{}'::jsonb)
    ON CONFLICT (id) DO NOTHING`);
  return repo;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-unharden-pathless-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'crontab'), [
    '#!/bin/sh',
    'case "$1" in',
    '  -l) [ -f "$CRONTAB_FILE" ] && cat "$CRONTAB_FILE" || exit 1 ;;',
    '  -) cat > "$CRONTAB_FILE" ;;',
    '  *) exit 2 ;;',
    'esac',
    '',
  ].join('\n'), { mode: 0o755 });
  env = {
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    CRONTAB_FILE: join(root, 'crontab.txt'),
    GBRAIN_HOME: join(root, 'home'),
    HOME: join(root, 'home'),
  };
  mkdirSync(env.HOME, { recursive: true });
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);

afterAll(async () => {
  await engine?.disconnect();
  rmSync(root, { recursive: true, force: true });
}, 60_000);

describe("a source with no checkout path never unhardens the working directory's repository", () => {
  test('gbrain sources remove <pathless>, run from inside a hardened checkout', async () => {
    await withEnv(env, async () => {
      const vault = await setup('vault');
      await inDir(vault, () => sources(['remove', 'pathless', '--confirm-destructive']));
      expect((await engine.executeRaw(`SELECT id FROM sources WHERE id = 'pathless'`)).length).toBe(0);
      expect(durability(vault, 'vault')).toEqual({ hook: true, credentialHelper: true, managedCredential: 'true', cron: true });
    });
  }, 60_000);

  test('gbrain sources unharden <pathless>, run from inside a hardened checkout', async () => {
    await withEnv(env, async () => {
      const notes = await setup('notes');
      await inDir(notes, () => sources(['unharden', 'pathless']));
      expect(durability(notes, 'notes')).toEqual({ hook: true, credentialHelper: true, managedCredential: 'true', cron: true });
    });
  }, 60_000);

  test('a relative checkout path is not resolved against the working directory either', async () => {
    await withEnv(env, async () => {
      const work = await setup('work');
      await inDir(root, async () => {
        const steps = await unhardenBrainRepo({ repoPath: 'work', sourceId: 'elsewhere' });
        expect(steps.map(s => `${s.step}:${s.status}`)).toEqual(['cron:skipped', 'hook:skipped', 'credential:skipped']);
      });
      expect(durability(work, 'work')).toEqual({ hook: true, credentialHelper: true, managedCredential: 'true', cron: true });
    });
  }, 60_000);

  test('the source being unhardened still loses its own hook, credential wiring and cron line', async () => {
    await withEnv(env, async () => {
      const own = await setup('own');
      await sources(['unharden', 'own']);
      expect(durability(own, 'own')).toEqual({ hook: false, credentialHelper: false, managedCredential: '', cron: false });
    });
  }, 60_000);
});
