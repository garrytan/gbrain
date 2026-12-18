/**
 * A hardened source (`gbrain sources harden`: a scheduled pull in the crontab, a post-commit auto-push hook, credential
 * wiring) loses that scaffolding on every path that deletes its row, not only on `gbrain sources remove`. Once the row
 * is gone, `gbrain sources unharden <id>` answers "not found", so a purge that skips the teardown leaves the scheduled
 * pull running and the hook pushing for a source the brain no longer has.
 *
 * Classic (unmanaged) brain, real git checkouts, a crontab stand-in on PATH that keeps the table in a file.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { hardenBrainRepo, installDurabilityCron } from '../src/core/brain-repo-durability.ts';
import { purgeExpiredSources } from '../src/core/destructive-guard.ts';
import { removeSource } from '../src/core/sources-ops.ts';
import { runSources } from '../src/commands/sources.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let root: string;
let env: Record<string, string>;

const GIT_IDENTITY = { GIT_AUTHOR_NAME: 'lab', GIT_AUTHOR_EMAIL: 'lab@example.invalid', GIT_COMMITTER_NAME: 'lab', GIT_COMMITTER_EMAIL: 'lab@example.invalid' };
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', env: { ...process.env, ...GIT_IDENTITY } });

const crontab = () => (existsSync(env.CRONTAB_FILE) ? readFileSync(env.CRONTAB_FILE, 'utf8') : '');
const hasCronLine = (id: string) => crontab().split('\n').some(line => line.endsWith(`# com.gbrain.brain-pull.${id}`));
const hasHook = (repo: string) => existsSync(join(repo, '.git', 'hooks', 'post-commit'));
const pageCount = async (id: string) =>
  Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages WHERE source_id = $1', [id]))[0]!.n);

/** A source checked out at `<root>/<id>`, registered on the brain with one page, then hardened. */
async function hardenedSource(id: string, archive: 'active' | 'archived' | 'expired'): Promise<string> {
  const repo = join(root, id);
  mkdirSync(join(repo, 'notes'), { recursive: true });
  git(root, 'init', '-q', '-b', 'main', repo);
  writeFileSync(join(repo, 'notes', 'one.md'), `---\ntype: note\ntitle: One\n---\n\nA note in ${id}.\n`);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  const window = archive === 'active' ? 'false, NULL, NULL'
    : archive === 'archived' ? "true, now(), now() + interval '72 hours'"
    : "true, now() - interval '73 hours', now() - interval '1 hour'";
  await engine.executeRaw(
    `INSERT INTO sources (id, name, local_path, config, archived, archived_at, archive_expires_at)
     VALUES ($1, $1, $2, '{"federated": false}'::jsonb, ${window})`, [id, repo]);
  await engine.putPage('notes/one', { type: 'note', title: 'One', compiled_truth: `A note in ${id}.`, timeline: '' }, { sourceId: id });
  const report = await hardenBrainRepo({ repoPath: repo, sourceId: id, installCron: true, verify: false });
  expect(report.steps.find(step => step.step === 'cron')?.status).toBe('fixed');
  expect(report.steps.find(step => step.step === 'hook')?.status).toBe('fixed');
  expect(hasCronLine(id)).toBe(true);
  expect(hasHook(repo)).toBe(true);
  return repo;
}

/** runSources ends a refused command with process.exit; turn that into a throw so a refusal fails the test. */
async function sources(args: string[]): Promise<void> {
  const exit = process.exit;
  process.exit = ((code?: number) => { throw new Error(`gbrain sources ${args.join(' ')} exited ${code}`); }) as typeof process.exit;
  try { await runSources(engine, args); } finally { process.exit = exit; }
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-purge-unharden-'));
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

beforeEach(() => { rmSync(env.CRONTAB_FILE, { force: true }); });

describe('deleting a hardened source takes down its scheduled pull and its hook', () => {
  test('sources remove (the path that already did)', async () => {
    await withEnv(env, async () => {
      const repo = await hardenedSource('viaremove', 'active');
      await sources(['remove', 'viaremove', '--confirm-destructive']);
      expect(await pageCount('viaremove')).toBe(0);
      expect(hasCronLine('viaremove')).toBe(false);
      expect(hasHook(repo)).toBe(false);
    });
  }, 60_000);

  test('sources purge <id> of an archived source', async () => {
    await withEnv(env, async () => {
      const repo = await hardenedSource('viapurge', 'archived');
      await sources(['purge', 'viapurge', '--confirm-destructive']);
      expect(await pageCount('viapurge')).toBe(0);
      expect(hasCronLine('viapurge')).toBe(false);
      expect(hasHook(repo)).toBe(false);
    });
  }, 60_000);

  test('the expired-archive purge (sources purge with no id, the cycle purge phase)', async () => {
    await withEnv(env, async () => {
      const repo = await hardenedSource('viasweep', 'expired');
      const kept = await hardenedSource('stillarchived', 'archived');
      const result = await purgeExpiredSources(engine);
      expect(result.purged).toEqual(['viasweep']);
      expect(hasCronLine('viasweep')).toBe(false);
      expect(hasHook(repo)).toBe(false);
      // An archive still inside its recovery window keeps everything.
      expect(await pageCount('stillarchived')).toBe(1);
      expect(hasCronLine('stillarchived')).toBe(true);
      expect(hasHook(kept)).toBe(true);
    });
  }, 60_000);

  test('the sources_remove operation (removeSource)', async () => {
    await withEnv(env, async () => {
      const repo = await hardenedSource('viaop', 'active');
      const result = await removeSource(engine, { id: 'viaop', confirmDestructive: true });
      expect(result.pages_deleted).toBe(1);
      expect(hasCronLine('viaop')).toBe(false);
      expect(hasHook(repo)).toBe(false);
    });
  }, 60_000);

  test('a purged source with no checkout loses its cron line, and the repository the command runs in keeps its hook', async () => {
    await withEnv(env, async () => {
      const here = await hardenedSource('workdir', 'active');
      await engine.executeRaw(
        `INSERT INTO sources (id, name, local_path, config, archived, archived_at, archive_expires_at)
         VALUES ('nopath', 'nopath', NULL, '{}'::jsonb, true, now(), now() + interval '72 hours')`);
      expect(installDurabilityCron('nopath', join(root, 'gone'), 'main', 1800, false, 'linux').status).toBe('fixed');
      const cwd = process.cwd();
      process.chdir(here);
      try {
        await sources(['purge', 'nopath', '--confirm-destructive']);
      } finally {
        process.chdir(cwd);
      }
      expect(hasCronLine('nopath')).toBe(false);
      expect(hasCronLine('workdir')).toBe(true);
      expect(hasHook(here)).toBe(true);
    });
  }, 60_000);
});
